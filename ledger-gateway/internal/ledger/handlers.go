// handlers.go — HTTP API matching the tb-sidecar contract that
// server/tbClient.ts speaks (W4-B item 1, 2026-11-30):
//
//	POST /transfers            {debitAccountId,creditAccountId,amount,ledger?,code?,ref?,id?} → {id,status,syncStatus}
//	POST /accounts             {id,agentId?,ledger?,code?,flags?} → {id,status}
//	POST /accounts/batch       {accounts:[...]} → {results:[...]}
//	GET  /accounts/{id}        → account view (u128 id, posted balances, kobo)
//	GET  /agent/{agentId}/balance → {agentId,accountId,balanceKobo,...} (float-<agentId>)
//	GET  /health               → 200 ok / 503 with the failing dependency named
//	GET  /metrics              → Prometheus text format
//	GET  /sync/status          → {status:"synced"} (no replication hop here)
//
// Fail-closed: any TB error surfaces as 5xx with the real reason; idem-
// potency conflicts are 409; cross-cluster transfers are 422 (never
// silently half-posted).
package ledger

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	tb "github.com/tigerbeetle/tigerbeetle-go"
)

// Server wires the batcher + shard clients to the HTTP contract.
type Server struct {
	Batcher  *Batcher
	Clients  map[string]*ShardClient
	Shards   ShardMap
	Registry *RefRegistry
	Metrics  *Metrics
}

// AccountRequest mirrors the sidecar's POST /accounts body.
type AccountRequest struct {
	ID      string `json:"id"`
	AgentID string `json:"agentId,omitempty"`
	Ledger  uint32 `json:"ledger,omitempty"`
	Code    uint16 `json:"code,omitempty"`
	Flags   uint16 `json:"flags,omitempty"`
}

// Routes returns the gateway's HTTP handler.
func (s *Server) Routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /transfers", s.handleTransfer)
	mux.HandleFunc("POST /accounts", s.handleCreateAccount)
	mux.HandleFunc("POST /accounts/batch", s.handleCreateAccountsBatch)
	mux.HandleFunc("GET /accounts/", s.handleGetAccount)
	mux.HandleFunc("GET /agent/", s.handleAgentBalance)
	mux.HandleFunc("GET /health", s.handleHealth)
	mux.HandleFunc("GET /metrics", s.handleMetrics)
	mux.HandleFunc("GET /sync/status", s.handleSyncStatus)
	return mux
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, code int, kind, msg string) {
	writeJSON(w, code, map[string]string{"error": kind, "message": msg})
}

func (s *Server) handleTransfer(w http.ResponseWriter, r *http.Request) {
	var req TransferRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "invalid JSON: "+err.Error())
		return
	}
	if req.DebitAccountID == "" || req.CreditAccountID == "" || req.Amount == 0 {
		writeErr(w, http.StatusBadRequest, "bad_request", "debitAccountId, creditAccountId and non-zero amount are required")
		return
	}
	s.Metrics.AddSubmitted()

	// Idempotency: same ref+payload replays; same ref+different payload 409s.
	var hash string
	if req.Ref != "" {
		hash = PayloadHash(req)
		if out, hit, err := s.Registry.Check(req.Ref, hash); err != nil {
			var conflict *RefConflictError
			if errors.As(err, &conflict) {
				writeErr(w, http.StatusConflict, "idempotency_conflict", err.Error())
				return
			}
		} else if hit {
			s.Metrics.AddReplayed()
			writeJSON(w, http.StatusOK, transferResponse(out, true))
			return
		}
	}

	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	out := s.Batcher.Submit(ctx, req)
	if out.Err != nil {
		s.Metrics.AddFailed()
		status := http.StatusBadGateway
		if strings.Contains(out.Err.Error(), "cross-shard") {
			status = http.StatusUnprocessableEntity
		}
		writeErr(w, status, "transfer_rejected", out.Err.Error())
		return
	}
	if out.TBStatus == "exists" {
		s.Metrics.AddReplayed()
	} else {
		s.Metrics.AddCommitted()
	}
	if req.Ref != "" {
		s.Registry.Record(req.Ref, hash, out)
	}
	writeJSON(w, http.StatusOK, transferResponse(out, out.TBStatus == "exists"))
}

func transferResponse(out TransferOutcome, replay bool) map[string]any {
	return map[string]any{
		"id":         out.TransferID,
		"status":     "committed", // replay of a committed transfer — same status
		"syncStatus": "synced",    // no async replication hop in the gateway
		"tbStatus":   out.TBStatus,
		"replay":     replay,
	}
}

func (s *Server) handleCreateAccount(w http.ResponseWriter, r *http.Request) {
	var req AccountRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "invalid JSON: "+err.Error())
		return
	}
	if req.ID == "" {
		writeErr(w, http.StatusBadRequest, "bad_request", "id is required")
		return
	}
	res, err := s.createAccounts([]AccountRequest{req})
	if err != nil {
		writeErr(w, http.StatusBadGateway, "tigerbeetle_error", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"id": req.ID, "status": res})
}

func (s *Server) handleCreateAccountsBatch(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Accounts []AccountRequest `json:"accounts"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "invalid JSON: "+err.Error())
		return
	}
	if len(body.Accounts) == 0 {
		writeErr(w, http.StatusBadRequest, "bad_request", "accounts must be non-empty")
		return
	}
	res, err := s.createAccounts(body.Accounts)
	if err != nil {
		writeErr(w, http.StatusBadGateway, "tigerbeetle_error", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"results": res})
}

// createAccounts routes each account to its shard (accounts are
// single-shard objects — no cross-shard atomicity concern).
func (s *Server) createAccounts(reqs []AccountRequest) (any, error) {
	byShard := make(map[string][]tb.Account)
	for _, req := range reqs {
		key := s.Shards.Route(req.ID)
		ledger := req.Ledger
		if ledger == 0 {
			ledger = 1
		}
		byShard[key] = append(byShard[key], tb.Account{
			ID:          AccountID(req.ID),
			Ledger:      ledger,
			Code:        req.Code,
			Flags:       req.Flags,
			UserData128: UserDataTag(req.ID),
		})
	}
	statuses := make([]string, 0, len(reqs))
	for key, accs := range byShard {
		sc := s.Clients[key]
		if sc == nil {
			return nil, fmt.Errorf("no TB client for shard %q", key)
		}
		results, err := sc.Client.CreateAccounts(accs)
		if err != nil {
			return nil, fmt.Errorf("tigerbeetle CreateAccounts (shard %s): %w", key, err)
		}
		// 2026-11-30 (measured, TB 0.17): positional per-event results.
		if len(results) != len(accs) {
			return nil, fmt.Errorf("tigerbeetle returned %d results for %d accounts", len(results), len(accs))
		}
		for _, r := range results {
			statuses = append(statuses, strings.ToLower(r.Status.String()))
		}
	}
	return statuses, nil
}

// lookupAccount resolves a string id on its shard.
func (s *Server) lookupAccount(stringID string) (*tb.Account, error) {
	key := s.Shards.Route(stringID)
	sc := s.Clients[key]
	if sc == nil {
		return nil, fmt.Errorf("no TB client for shard %q", key)
	}
	accs, err := sc.Client.LookupAccounts([]tb.Uint128{AccountID(stringID)})
	if err != nil {
		return nil, fmt.Errorf("tigerbeetle LookupAccounts: %w", err)
	}
	if len(accs) == 0 {
		return nil, nil // not found — honest 404 at the handler
	}
	return &accs[0], nil
}

func accountView(stringID string, a *tb.Account) map[string]any {
	dr := a.DebitsPosted.BigInt()
	cr := a.CreditsPosted.BigInt()
	bal := cr.Sub(cr, dr)
	return map[string]any{
		"id":             stringID,
		"u128":           a.ID.String(),
		"ledger":         a.Ledger,
		"code":           a.Code,
		"flags":          a.Flags,
		"debits_posted":  dr.String(),
		"credits_posted": cr.String(),
		"balanceKobo":    bal.String(),
	}
}

func (s *Server) handleGetAccount(w http.ResponseWriter, r *http.Request) {
	stringID := strings.TrimPrefix(r.URL.Path, "/accounts/")
	a, err := s.lookupAccount(stringID)
	if err != nil {
		writeErr(w, http.StatusBadGateway, "tigerbeetle_error", err.Error())
		return
	}
	if a == nil {
		writeErr(w, http.StatusNotFound, "account_not_found", "ledger account '"+stringID+"' does not exist")
		return
	}
	writeJSON(w, http.StatusOK, accountView(stringID, a))
}

func (s *Server) handleAgentBalance(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/agent/")
	agentID := strings.TrimSuffix(rest, "/balance")
	a, err := s.lookupAccount("float-" + agentID)
	if err != nil {
		writeErr(w, http.StatusBadGateway, "tigerbeetle_error", err.Error())
		return
	}
	if a == nil {
		writeErr(w, http.StatusNotFound, "account_not_found", "no ledger account for agent '"+agentID+"'")
		return
	}
	v := accountView("float-"+agentID, a)
	v["agentId"] = agentID
	v["accountId"] = "float-" + agentID
	writeJSON(w, http.StatusOK, v)
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	// Real check: lookup round-trips every configured shard.
	for key, sc := range s.Clients {
		if _, err := sc.Client.LookupAccounts([]tb.Uint128{tb.ToUint128(1)}); err != nil {
			writeErr(w, http.StatusServiceUnavailable, "unhealthy",
				fmt.Sprintf("tigerbeetle shard %q unreachable: %s", key, err.Error()))
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (s *Server) handleMetrics(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/plain; version=0.0.4")
	_, _ = w.Write([]byte(s.Metrics.Render()))
}

func (s *Server) handleSyncStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{"status": "synced"})
}
