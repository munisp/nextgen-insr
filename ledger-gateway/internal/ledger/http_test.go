// http_test.go — HTTP contract tests against the real TB-backed server
// (W4-B item 1, 2026-11-30). Same live-TB requirement as ledger_test.go.
package ledger

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func newTestHTTPServer(t *testing.T) (*httptest.Server, *Batcher) {
	addr := testTBAddr(t)
	b, clients := newTestBatcher(t, addr)
	srv := &Server{
		Batcher:  b,
		Clients:  clients,
		Shards:   nil,
		Registry: NewRefRegistry(time.Hour, 10_000),
		Metrics:  NewMetrics(),
	}
	ts := httptest.NewServer(srv.Routes())
	t.Cleanup(ts.Close)
	return ts, b
}

func TestHTTPContract(t *testing.T) {
	ts, _ := newTestHTTPServer(t)
	suffix := fmt.Sprintf("h%d", time.Now().UnixNano()%1_000_000_000)
	src, dst := "http-src-"+suffix, "http-dst-"+suffix

	post := func(path string, body any) (int, map[string]any) {
		b, _ := json.Marshal(body)
		res, err := http.Post(ts.URL+path, "application/json", bytes.NewReader(b))
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		defer res.Body.Close()
		var v map[string]any
		_ = json.NewDecoder(res.Body).Decode(&v)
		return res.StatusCode, v
	}

	// Accounts (pool included — idempotent if it exists from another test).
	if code, _ := post("/accounts", AccountRequest{ID: "platform-float-pool", Code: 1}); code != 200 {
		t.Fatalf("create pool: %d", code)
	}
	if code, _ := post("/accounts", AccountRequest{ID: src, Code: 1}); code != 200 {
		t.Fatalf("create src: %d", code)
	}
	if code, _ := post("/accounts", AccountRequest{ID: dst, Code: 1}); code != 200 {
		t.Fatalf("create dst: %d", code)
	}

	// Transfer.
	code, v := post("/transfers", TransferRequest{
		DebitAccountID: "platform-float-pool", CreditAccountID: src,
		Amount: 5000, Ledger: 1, Code: 1, Ref: "HTTP-FUND-" + suffix,
	})
	if code != 200 {
		t.Fatalf("fund transfer: %d %v", code, v)
	}
	if v["status"] != "committed" || v["syncStatus"] != "synced" {
		t.Fatalf("contract: %+v", v)
	}
	if v["id"] == nil || v["id"] == "" {
		t.Fatalf("missing transfer id: %+v", v)
	}

	// Idempotent replay via the registry (same ref+payload).
	code2, _ := post("/transfers", TransferRequest{
		DebitAccountID: "platform-float-pool", CreditAccountID: src,
		Amount: 5000, Ledger: 1, Code: 1, Ref: "HTTP-FUND-" + suffix,
	})
	if code2 != 200 {
		t.Fatalf("replay: %d", code2)
	}

	// Same ref, different payload → 409 (registry).
	code3, _ := post("/transfers", TransferRequest{
		DebitAccountID: "platform-float-pool", CreditAccountID: src,
		Amount: 9999, Ledger: 1, Code: 1, Ref: "HTTP-FUND-" + suffix,
	})
	if code3 != http.StatusConflict {
		t.Fatalf("payload conflict = %d, want 409", code3)
	}

	// Account view: src credited exactly 5000 once (replay did not double).
	res, err := http.Get(ts.URL + "/accounts/" + src)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var av map[string]any
	_ = json.NewDecoder(res.Body).Decode(&av)
	if av["credits_posted"] != "5000" {
		t.Fatalf("src credits_posted = %v, want 5000 (no double-post)", av["credits_posted"])
	}

	// 404 for unknown account (honest, not fabricated zero).
	res404, _ := http.Get(ts.URL + "/accounts/never-existed-" + suffix)
	if res404.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown account = %d, want 404", res404.StatusCode)
	}

	// Health + metrics are real.
	health, _ := http.Get(ts.URL + "/health")
	if health.StatusCode != 200 {
		t.Fatalf("health = %d", health.StatusCode)
	}
	met, _ := http.Get(ts.URL + "/metrics")
	buf := make([]byte, 4096)
	n, _ := met.Body.Read(buf)
	met.Body.Close()
	if !bytes.Contains(buf[:n], []byte("ledger_gateway_transfers_committed_total")) {
		t.Fatal("metrics missing committed counter")
	}
}
