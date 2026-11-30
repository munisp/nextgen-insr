// mojaloop-settlement-sidecar (port 8050) — implements the ILP settlement
// contract that server/middleware/settlementMiddleware.ts calls
// (initiateIlpSettlementTransfer). Ticket T-W1-1 (W1 → W4 infra-opt),
// 2026-11-30.
//
// Contract (the middleware's exact shape):
//
//	POST /mojaloop/settlement-transfer
//	  {payerFsp, payeeFsp, amount, currency, transactionRef}
//	  → 200 {transferId, ilpPacket, condition}
//
// Honesty policy (same as settlement-gateway): every downstream hop is a
// REAL FSPIOP call against the configured Mojaloop switch
// (MOJALOOP_URL — quoting service path /quotes then /transfers). The
// ilpPacket and condition returned to the caller come from the SWITCH's
// quote response (payee-side ILP fulfilment terms) — they are never
// fabricated locally. When MOJALOOP_URL is unset the service returns 503
// naming the missing dependency; a settlement is never reported as
// completed against nothing.
//
// Sequence (Mojaloop FSPIOP 1.1, simplified two-call settlement):
//  1. POST {MOJALOOP_URL}/quotes        — real quote; the response carries
//     ilpPacket + condition prepared by the payee FSP.
//  2. POST {MOJALOOP_URL}/transfers     — real transfer prepare carrying
//     the SAME ilpPacket/condition; transferId = the quote's transferId.
//
// Fail-closed: any non-2xx, timeout, or missing field fails the request
// with the upstream detail; nothing is cached as success.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"time"
)

var (
	port        = envOr("PORT", "8050")
	mojaloopURL = os.Getenv("MOJALOOP_URL") // e.g. http://ml-api-adapter:4000 — REQUIRED for transfers
	httpClient  = &http.Client{Timeout: 15 * time.Second}
)

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

type settlementRequest struct {
	PayerFsp       string  `json:"payerFsp"`
	PayeeFsp       string  `json:"payeeFsp"`
	Amount         float64 `json:"amount"`
	Currency       string  `json:"currency"`
	TransactionRef string  `json:"transactionRef"`
}

type settlementResponse struct {
	TransferID string `json:"transferId"`
	IlpPacket  string `json:"ilpPacket"`
	Condition  string `json:"condition"`
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func writeErr(w http.ResponseWriter, code int, kind, msg string) {
	writeJSON(w, code, map[string]string{"error": kind, "message": msg})
}

// fspiopPost issues one real FSPIOP call and decodes the response.
func fspiopPost(ctx context.Context, path string, body any, out any) error {
	if mojaloopURL == "" {
		return fmt.Errorf("MOJALOOP_URL is not configured (fail-closed: no Mojaloop switch to settle against)")
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, mojaloopURL+path, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	// FSPIOP content types (Mojaloop 1.1).
	req.Header.Set("Content-Type", "application/vnd.interoperability.quotes+json;version=1.0")
	req.Header.Set("Accept", "application/vnd.interoperability.quotes+json;version=1.0")
	req.Header.Set("FSPIOP-Source", envOr("FSPIOP_SOURCE", "insureportal"))
	req.Header.Set("Date", time.Now().UTC().Format(http.TimeFormat))
	res, err := httpClient.Do(req)
	if err != nil {
		return fmt.Errorf("mojaloop %s: %w", path, err)
	}
	defer res.Body.Close()
	rawRes, err := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if err != nil {
		return err
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return fmt.Errorf("mojaloop %s: HTTP %d: %s", path, res.StatusCode, string(rawRes)[:min(300, len(rawRes))])
	}
	if out != nil {
		if err := json.Unmarshal(rawRes, out); err != nil {
			return fmt.Errorf("mojaloop %s: response parse: %w", path, err)
		}
	}
	return nil
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func handleSettlementTransfer(w http.ResponseWriter, r *http.Request) {
	var req settlementRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "bad_request", "invalid JSON: "+err.Error())
		return
	}
	if req.PayerFsp == "" || req.PayeeFsp == "" || req.Amount <= 0 || req.Currency == "" || req.TransactionRef == "" {
		writeErr(w, http.StatusBadRequest, "bad_request", "payerFsp, payeeFsp, amount>0, currency, transactionRef are required")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()

	// 1. REAL quote (transactionId doubles as the settlement reference).
	quoteReq := map[string]any{
		"transactionId": req.TransactionRef,
		"payer":         map[string]any{"partyIdInfo": map[string]any{"partyIdType": "FSPIOPID", "partyIdentifier": req.PayerFsp}},
		"payee":         map[string]any{"partyIdInfo": map[string]any{"partyIdType": "FSPIOPID", "partyIdentifier": req.PayeeFsp}},
		"amount":        map[string]any{"amount": fmt.Sprintf("%.2f", req.Amount), "currency": req.Currency},
		"amountType":    "SEND",
		"transactionType": map[string]any{
			"scenario": "TRANSFER", "initiator": "PAYER", "initiatorType": "BUSINESS",
		},
	}
	var quoteRes struct {
		IlpPacket string `json:"ilpPacket"`
		Condition string `json:"condition"`
	}
	if err := fspiopPost(ctx, "/quotes", quoteReq, &quoteRes); err != nil {
		writeErr(w, http.StatusBadGateway, "mojaloop_quote_failed", err.Error())
		return
	}
	if quoteRes.IlpPacket == "" || quoteRes.Condition == "" {
		writeErr(w, http.StatusBadGateway, "mojaloop_quote_failed",
			"quote response missing ilpPacket/condition — refusing to fabricate ILP terms (fail-closed)")
		return
	}

	// 2. REAL transfer prepare with the quote's ILP terms.
	transferReq := map[string]any{
		"transferId": req.TransactionRef,
		"payerFsp":   req.PayerFsp,
		"payeeFsp":   req.PayeeFsp,
		"amount":     map[string]any{"amount": fmt.Sprintf("%.2f", req.Amount), "currency": req.Currency},
		"ilpPacket":  quoteRes.IlpPacket,
		"condition":  quoteRes.Condition,
		"expiration": time.Now().Add(5 * time.Minute).UTC().Format(time.RFC3339),
	}
	if err := fspiopPost(ctx, "/transfers", transferReq, nil); err != nil {
		writeErr(w, http.StatusBadGateway, "mojaloop_transfer_failed", err.Error())
		return
	}

	writeJSON(w, http.StatusOK, settlementResponse{
		TransferID: req.TransactionRef,
		IlpPacket:  quoteRes.IlpPacket,
		Condition:  quoteRes.Condition,
	})
}

func handleHealth(w http.ResponseWriter, _ *http.Request) {
	if mojaloopURL == "" {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{
			"status": "degraded", "dependency": "MOJALOOP_URL not configured",
		})
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "mojaloop": mojaloopURL})
}

func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /mojaloop/settlement-transfer", handleSettlementTransfer)
	mux.HandleFunc("GET /health", handleHealth)
	log.Printf("[mojaloop-settlement-sidecar] listening on :%s (MOJALOOP_URL configured: %v)", port, mojaloopURL != "")
	log.Fatal(http.ListenAndServe(":"+port, mux))
}
