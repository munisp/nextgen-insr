// bench — honest in-sandbox benchmark for the ledger-gateway
// (W4-B item 1, 2026-11-30).
//
// Measures, against ONE REAL single-node TigerBeetle cluster (0.17.9, THP
// disabled, sandbox hardware):
//
//	Path A (gateway, autobatched): N transfers submitted as N CONCURRENT
//	    HTTP POSTs to the gateway; the batcher coalesces them into few
//	    CreateTransfers calls. Wall time → effective TPS.
//	Path B (sequential, per-request): N transfers as N SEQUENTIAL
//	    CreateTransfers(1) calls via the raw Go client — the same shape a
//	    per-request HTTP sidecar forces (one round trip per transfer).
//
// What this honestly shows: autobatch amortization of per-op round-trip
// overhead under concurrent load. What it does NOT show: production
// cluster TPS, WAN behavior, replica consensus, or the Node tRPC path's
// own overhead (not measured here).
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"sync"
	"time"

	tb "github.com/tigerbeetle/tigerbeetle-go"

	"github.com/insureportal/ledger-gateway/internal/ledger"
)

func main() {
	tbAddr := getenv("TB_ADDRESSES", "127.0.0.1:3100")
	gwURL := getenv("GATEWAY_URL", "http://127.0.0.1:3101")
	n := 20000
	if v := os.Getenv("BENCH_N"); v != "" {
		fmt.Sscanf(v, "%d", &n)
	}
	conc := 200
	if v := os.Getenv("BENCH_CONC"); v != "" {
		fmt.Sscanf(v, "%d", &conc)
	}

	c, err := tb.NewClient(tb.ToUint128(0), []string{tbAddr})
	must(err)
	defer c.Close()

	suffix := fmt.Sprintf("%d", time.Now().UnixNano()%1_000_000_000)
	dst := "bench-dst-" + suffix
	pool := "platform-float-pool"
	mk := func(id string) {
		a := tb.Account{ID: ledger.AccountID(id), Ledger: 1, Code: 1}
		if _, err := c.CreateAccounts([]tb.Account{a}); err != nil {
			must(err)
		}
	}
	mk(pool)
	mk(dst)

	fmt.Printf("benchmark: N=%d transfers, concurrency=%d, TB=%s, gateway=%s\n", n, conc, tbAddr, gwURL)

	// ── Path A: concurrent HTTP through the gateway (autobatched) ──────
	start := time.Now()
	var wg sync.WaitGroup
	errCh := make(chan error, n)
	sem := make(chan struct{}, conc)
	client := &http.Client{Timeout: 60 * time.Second}
	for i := 0; i < n; i++ {
		wg.Add(1)
		sem <- struct{}{}
		go func(i int) {
			defer wg.Done()
			defer func() { <-sem }()
			body, _ := json.Marshal(map[string]any{
				"debitAccountId":  pool,
				"creditAccountId": dst,
				"amount":          1,
				"ledger":          1,
				"code":            1,
				"ref":             fmt.Sprintf("BENCH-A-%s-%d", suffix, i),
			})
			res, err := client.Post(gwURL+"/transfers", "application/json", bytes.NewReader(body))
			if err != nil {
				errCh <- err
				return
			}
			defer res.Body.Close()
			if res.StatusCode != 200 {
				var v map[string]any
				_ = json.NewDecoder(res.Body).Decode(&v)
				errCh <- fmt.Errorf("status %d: %v", res.StatusCode, v)
			}
		}(i)
	}
	wg.Wait()
	close(errCh)
	for e := range errCh {
		must(e)
	}
	durA := time.Since(start)
	fmt.Printf("PATH A (gateway autobatched, concurrency %d): %d transfers in %s → %.0f TPS\n",
		conc, n, durA.Round(time.Millisecond), float64(n)/durA.Seconds())

	// ── Path B: sequential one-transfer-per-call (per-request shape) ───
	start = time.Now()
	for i := 0; i < n; i++ {
		tr := tb.Transfer{
			ID:              tb.ID(),
			DebitAccountID:  ledger.AccountID(pool),
			CreditAccountID: ledger.AccountID(dst),
			Amount:          tb.ToUint128(1),
			Ledger:          1,
			Code:            1,
		}
		if _, err := c.CreateTransfers([]tb.Transfer{tr}); err != nil {
			must(err)
		}
	}
	durB := time.Since(start)
	fmt.Printf("PATH B (sequential 1-transfer calls): %d transfers in %s → %.0f TPS\n",
		n, durB.Round(time.Millisecond), float64(n)/durB.Seconds())
	fmt.Printf("autobatch factor: %.1fx\n", durB.Seconds()/durA.Seconds())

	// Conservation check: dst must hold exactly 2N kobo.
	accts, err := c.LookupAccounts([]tb.Uint128{ledger.AccountID(dst)})
	must(err)
	if len(accts) != 1 {
		must(fmt.Errorf("dst lookup"))
	}
	got := accts[0].CreditsPosted.BigInt().String()
	want := fmt.Sprintf("%d", 2*n)
	fmt.Printf("conservation: dst credits_posted=%s want=%s %s\n", got, want, map[bool]string{true: "OK", false: "MISMATCH"}[got == want])
	if got != want {
		os.Exit(1)
	}
}

func getenv(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func must(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, "bench:", err)
		os.Exit(1)
	}
}
