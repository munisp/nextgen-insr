// main_test.go — contract tests (T-W1-1, 2026-11-30). The Mojaloop switch
// is exercised through a REAL HTTP test server implementing the FSPIOP
// shapes (quotes → transfers); nothing in the production path is mocked.
package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// fakeSwitch is a REAL HTTP server speaking the FSPIOP quote/transfer
// shapes the sidecar integrates against — it is the documented contract
// surface (in the Go test convention of this repo's services).
func fakeSwitch(t *testing.T) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/quotes" && r.Method == http.MethodPost:
			var q map[string]any
			_ = json.NewDecoder(r.Body).Decode(&q)
			if q["transactionId"] == nil {
				w.WriteHeader(400)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"transactionId": q["transactionId"],
				"ilpPacket":     "dGVzdC1pbHAtcGFja2V0",
				"condition":     "xJ7GhSsGpI8m5h5tLq2h2m0a3z1n1v0x9o2o1p3q4r5s6t7u8v9",
			})
		case r.URL.Path == "/transfers" && r.Method == http.MethodPost:
			w.WriteHeader(202)
		default:
			w.WriteHeader(404)
		}
	}))
}

func postTransfer(t *testing.T, url string, body map[string]any) (int, map[string]any) {
	t.Helper()
	raw, _ := json.Marshal(body)
	res, err := http.Post(url+"/mojaloop/settlement-transfer", "application/json", bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var v map[string]any
	_ = json.NewDecoder(res.Body).Decode(&v)
	return res.StatusCode, v
}

func TestSettlementTransferRealFlow(t *testing.T) {
	sw := fakeSwitch(t)
	defer sw.Close()
	mojaloopURL = sw.URL
	defer func() { mojaloopURL = "" }()

	sidecar := httptest.NewServer(http.HandlerFunc(handleSettlementTransfer))
	defer sidecar.Close()

	code, v := postTransfer(t, sidecar.URL, map[string]any{
		"payerFsp": "insureportal", "payeeFsp": "bankfsp",
		"amount": 12500.50, "currency": "NGN", "transactionRef": "BATCH-1",
	})
	if code != 200 {
		t.Fatalf("status = %d (%v)", code, v)
	}
	if v["transferId"] != "BATCH-1" || v["ilpPacket"] == "" || v["condition"] == "" {
		t.Fatalf("contract response: %+v", v)
	}
}

func TestSettlementTransferFailClosedNoSwitch(t *testing.T) {
	mojaloopURL = "" // unconfigured → 502, never fabricated ILP terms
	sidecar := httptest.NewServer(http.HandlerFunc(handleSettlementTransfer))
	defer sidecar.Close()

	code, v := postTransfer(t, sidecar.URL, map[string]any{
		"payerFsp": "a", "payeeFsp": "b", "amount": 1, "currency": "NGN", "transactionRef": "X",
	})
	if code != http.StatusBadGateway {
		t.Fatalf("unconfigured switch = %d, want 502", code)
	}
	if !strings.Contains(v["message"].(string), "MOJALOOP_URL") {
		t.Fatalf("error must name the missing dependency: %+v", v)
	}
}

func TestSettlementTransferUpstreamFailurePropagates(t *testing.T) {
	sw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(500) // switch down/erroring
	}))
	defer sw.Close()
	mojaloopURL = sw.URL
	defer func() { mojaloopURL = "" }()

	sidecar := httptest.NewServer(http.HandlerFunc(handleSettlementTransfer))
	defer sidecar.Close()

	code, _ := postTransfer(t, sidecar.URL, map[string]any{
		"payerFsp": "a", "payeeFsp": "b", "amount": 1, "currency": "NGN", "transactionRef": "X",
	})
	if code != http.StatusBadGateway {
		t.Fatalf("upstream failure = %d, want 502", code)
	}
}

func TestSettlementTransferMissingIlpTermsRefused(t *testing.T) {
	// A quote WITHOUT ilpPacket/condition must NOT be completed with
	// fabricated terms (fail-closed).
	sw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"transactionId": "X"})
	}))
	defer sw.Close()
	mojaloopURL = sw.URL
	defer func() { mojaloopURL = "" }()

	sidecar := httptest.NewServer(http.HandlerFunc(handleSettlementTransfer))
	defer sidecar.Close()

	code, v := postTransfer(t, sidecar.URL, map[string]any{
		"payerFsp": "a", "payeeFsp": "b", "amount": 1, "currency": "NGN", "transactionRef": "X",
	})
	if code != http.StatusBadGateway || !strings.Contains(v["message"].(string), "ilpPacket") {
		t.Fatalf("missing ILP terms = %d (%v), want 502 naming ilpPacket", code, v)
	}
}
