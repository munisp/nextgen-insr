// ledger_test.go — unit tests (no TB needed) + REAL integration tests
// against a live TigerBeetle (W4-B item 1, 2026-11-30).
//
// Integration legs require TB at LEDGER_GATEWAY_TEST_TB (default
// 127.0.0.1:3100); they SKIP loudly when unreachable — they are never
// faked against a mock.
package ledger

import (
	"context"
	"fmt"
	"net"
	"os"
	"sync"
	"testing"
	"time"

	tb "github.com/tigerbeetle/tigerbeetle-go"
)

// ── Unit: id mapping ─────────────────────────────────────────────────────

func TestAccountIDDeterministic(t *testing.T) {
	a := AccountID("float-42")
	b := AccountID("float-42")
	if a != b {
		t.Fatalf("non-deterministic mapping: %v vs %v", a, b)
	}
	if AccountID("float-42") == AccountID("float-43") {
		t.Fatal("distinct ids collided")
	}
	// Well-known pools match server/tbClient.ts TB_ACCOUNT constants.
	if got := AccountID("platform-commission-pool").BigInt().String(); got != "1000000000000006" {
		t.Fatalf("commission pool = %s, want 1000000000000006", got)
	}
	if got := AccountID("platform-float-pool").BigInt().String(); got != "1000000000000001" {
		t.Fatalf("float pool = %s, want 1000000000000001", got)
	}
}

func TestTransferIDDeterministic(t *testing.T) {
	if TransferID("PO-1") != TransferID("PO-1") {
		t.Fatal("transfer id not deterministic")
	}
	if TransferID("PO-1") == TransferID("PO-2") {
		t.Fatal("distinct refs collided")
	}
}

// ── Unit: shard routing ──────────────────────────────────────────────────

func TestShardRouting(t *testing.T) {
	var nilMap ShardMap
	if nilMap.Route("float-1") != "default" {
		t.Fatal("nil map must route everything to default (current behavior)")
	}
	m, err := ParseShardMap(`{"float-":"a:3000","agent-commission-":"a:3000","agent-":"b:3000","default":"c:3000"}`)
	if err != nil {
		t.Fatal(err)
	}
	if m.Route("agent-commission-7") != "agent-commission-" {
		t.Fatal("longest prefix must win")
	}
	if m.Route("agent-x") != "agent-" {
		t.Fatal("prefix routing broken")
	}
	if m.Route("other") != "default" {
		t.Fatal("default routing broken")
	}
	if m.SameCluster("float-1", "agent-commission-7") != true {
		t.Fatal("same-cluster pair must be same cluster")
	}
	if m.SameCluster("float-1", "agent-x") != false {
		t.Fatal("cross-cluster pair must NOT be same cluster")
	}
	if _, err := ParseShardMap(`{"float-":"a:3000"}`); err == nil {
		t.Fatal("missing default entry must fail")
	}
}

// ── Unit: ref registry ───────────────────────────────────────────────────

func TestRefRegistry(t *testing.T) {
	r := NewRefRegistry(50*time.Millisecond, 100)
	req := TransferRequest{DebitAccountID: "a", CreditAccountID: "b", Amount: 100, Ref: "R1"}
	h := PayloadHash(req)
	if _, hit, _ := r.Check("R1", h); hit {
		t.Fatal("miss expected")
	}
	r.Record("R1", h, TransferOutcome{TransferID: "x", TBStatus: "ok"})
	if out, hit, err := r.Check("R1", h); !hit || err != nil || out.TransferID != "x" {
		t.Fatalf("replay broken: hit=%v err=%v out=%+v", hit, err, out)
	}
	// Same ref, different payload → conflict.
	other := req
	other.Amount = 200
	if _, _, err := r.Check("R1", PayloadHash(other)); err == nil {
		t.Fatal("payload conflict must error")
	}
	// TTL expiry → miss.
	time.Sleep(60 * time.Millisecond)
	if _, hit, _ := r.Check("R1", h); hit {
		t.Fatal("expired entry must miss")
	}
}

// ── Integration: real TigerBeetle ────────────────────────────────────────

func testTBAddr(t *testing.T) string {
	addr := "127.0.0.1:3100"
	if v := os.Getenv("LEDGER_GATEWAY_TEST_TB"); v != "" {
		addr = v
	}
	conn, err := net.DialTimeout("tcp", addr, 500*time.Millisecond)
	if err != nil {
		t.Skipf("SKIP (no fake): real TigerBeetle unreachable at %s: %v", addr, err)
	}
	_ = conn.Close()
	return addr
}

func newTestBatcher(t *testing.T, addr string) (*Batcher, map[string]*ShardClient) {
	c, err := tb.NewClient(tb.ToUint128(0), []string{addr})
	if err != nil {
		t.Fatalf("tb client: %v", err)
	}
	clients := map[string]*ShardClient{"default": {Key: "default", Client: c}}
	b := NewBatcher(clients, nil, 4096, 64, time.Millisecond, NewMetrics())
	t.Cleanup(func() { b.Close(); c.Close() })
	return b, clients
}

func TestBatcherRealTB(t *testing.T) {
	addr := testTBAddr(t)
	b, clients := newTestBatcher(t, addr)
	suffix := fmt.Sprintf("t%d", time.Now().UnixNano()%1_000_000_000)
	src := "test-src-" + suffix
	dst := "test-dst-" + suffix

	// Create accounts (real). Flags 0x2 = debits_must_not_exceed_credits
	// on dst (0x1 is LINKED — not wanted here).
	srv := &Server{Clients: clients, Shards: nil}
	if _, err := srv.createAccounts([]AccountRequest{
		{ID: "platform-float-pool", Code: 1},
		{ID: src, Code: 1},
		{ID: dst, Code: 1, Flags: 2},
	}); err != nil {
		t.Fatalf("createAccounts: %v", err)
	}

	ctx := context.Background()
	// Fund src via the float pool (operator account, no debit constraint).
	out := b.Submit(ctx, TransferRequest{DebitAccountID: "platform-float-pool", CreditAccountID: src, Amount: 100_000, Ledger: 1, Code: 1, Ref: "FUND-" + suffix})
	if out.Err != nil {
		t.Fatalf("funding transfer: %v", out.Err)
	}

	// 100 concurrent transfers through the batcher — exact conservation.
	const n = 100
	var wg sync.WaitGroup
	errs := make(chan error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			o := b.Submit(ctx, TransferRequest{DebitAccountID: src, CreditAccountID: dst, Amount: 100, Ledger: 1, Code: 1, Ref: fmt.Sprintf("T-%s-%d", suffix, i)})
			if o.Err != nil {
				errs <- o.Err
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatalf("concurrent transfer: %v", e)
	}

	acct, err := srv.lookupAccount(dst)
	if err != nil || acct == nil {
		t.Fatalf("lookup dst: %v %v", acct, err)
	}
	if got := acct.CreditsPosted.BigInt().String(); got != "10000" {
		t.Fatalf("dst credits_posted = %s, want 10000 (100×100 exact)", got)
	}

	// Idempotent replay: same ref+payload converges (exists), no double-post.
	o1 := b.Submit(ctx, TransferRequest{DebitAccountID: src, CreditAccountID: dst, Amount: 7, Ledger: 1, Code: 1, Ref: "IDEM-" + suffix})
	if o1.Err != nil {
		t.Fatalf("first: %v", o1.Err)
	}
	o2 := b.Submit(ctx, TransferRequest{DebitAccountID: src, CreditAccountID: dst, Amount: 7, Ledger: 1, Code: 1, Ref: "IDEM-" + suffix})
	if o2.Err != nil {
		t.Fatalf("replay: %v", o2.Err)
	}
	acct2, _ := srv.lookupAccount(dst)
	if got := acct2.CreditsPosted.BigInt().String(); got != "10007" {
		t.Fatalf("after idempotent replay credits = %s, want 10007 (no double-post)", got)
	}

	// Payload conflict at TB level (deterministic id, different amount):
	// TB answers TransferExistsWithDifferentAmount — a real rejection.
	o3 := b.Submit(ctx, TransferRequest{DebitAccountID: src, CreditAccountID: dst, Amount: 8, Ledger: 1, Code: 1, Ref: "IDEM2-" + suffix})
	if o3.Err != nil {
		t.Fatalf("seed for conflict: %v", o3.Err)
	}
	o4 := b.Submit(ctx, TransferRequest{DebitAccountID: src, CreditAccountID: dst, Amount: 9, Ledger: 1, Code: 1, Ref: "IDEM2-" + suffix})
	if o4.Err == nil {
		t.Fatal("different-payload same-ref must fail (TB exists-with-different-amount)")
	}
}
