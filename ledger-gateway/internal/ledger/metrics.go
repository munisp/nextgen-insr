// metrics.go — Prometheus text-format metrics (W4-B item 1, 2026-11-30).
// Hand-rolled (no client_golang dependency): counters + flush stats, all
// real measurements from the batcher.
package ledger

import (
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Metrics is the gateway's metric registry.
type Metrics struct {
	transfersSubmitted atomic.Uint64
	transfersCommitted atomic.Uint64
	transfersReplayed  atomic.Uint64 // idempotent exists-replays
	transfersFailed    atomic.Uint64
	flushesTotal       atomic.Uint64
	flushErrors        atomic.Uint64
	flushSizeSum       atomic.Uint64
	flushLatencyNsSum  atomic.Uint64

	mu               sync.Mutex
	rejectedByStatus map[string]uint64
	batchesByKind    map[string]uint64
	startedAt        time.Time
}

func NewMetrics() *Metrics {
	return &Metrics{
		rejectedByStatus: make(map[string]uint64),
		batchesByKind:    make(map[string]uint64),
		startedAt:        time.Now(),
	}
}

func (m *Metrics) AddSubmitted() { m.transfersSubmitted.Add(1) }
func (m *Metrics) AddCommitted() { m.transfersCommitted.Add(1) }
func (m *Metrics) AddReplayed()  { m.transfersReplayed.Add(1) }
func (m *Metrics) AddFailed()    { m.transfersFailed.Add(1) }

func (m *Metrics) AddTransferRejected(shard, status string) {
	m.transfersFailed.Add(1)
	m.mu.Lock()
	m.rejectedByStatus[shard+"|"+status]++
	m.mu.Unlock()
}

func (m *Metrics) AddBatch(kind string, n int) {
	m.mu.Lock()
	m.batchesByKind[kind] += uint64(n)
	m.mu.Unlock()
}

// ObserveFlush records one CreateTransfers call.
func (m *Metrics) ObserveFlush(shard string, size int, latency time.Duration, ok bool) {
	m.flushesTotal.Add(1)
	m.flushSizeSum.Add(uint64(size))
	m.flushLatencyNsSum.Add(uint64(latency.Nanoseconds()))
	if !ok {
		m.flushErrors.Add(1)
	}
	m.mu.Lock()
	m.batchesByKind["shard:"+shard] += uint64(size)
	m.mu.Unlock()
}

// Render produces the Prometheus text exposition format.
func (m *Metrics) Render() string {
	var b strings.Builder
	w := func(name, help string, v uint64) {
		fmt.Fprintf(&b, "# HELP %s %s\n# TYPE %s counter\n%s %d\n", name, help, name, name, v)
	}
	w("ledger_gateway_transfers_submitted_total", "Transfer requests accepted by the API.", m.transfersSubmitted.Load())
	w("ledger_gateway_transfers_committed_total", "Transfers committed to TigerBeetle.", m.transfersCommitted.Load())
	w("ledger_gateway_transfers_replayed_total", "Idempotent replays (registry hit or TB exists).", m.transfersReplayed.Load())
	w("ledger_gateway_transfers_failed_total", "Transfers that failed (rejected or transport error).", m.transfersFailed.Load())
	w("ledger_gateway_flushes_total", "CreateTransfers calls made to TigerBeetle.", m.flushesTotal.Load())
	w("ledger_gateway_flush_errors_total", "CreateTransfers calls that failed at transport level.", m.flushErrors.Load())
	w("ledger_gateway_flush_size_sum", "Total events sent inside flushes.", m.flushSizeSum.Load())
	fmt.Fprintf(&b, "# HELP ledger_gateway_flush_latency_seconds_sum Total TB call latency.\n# TYPE ledger_gateway_flush_latency_seconds_sum counter\nledger_gateway_flush_latency_seconds_sum %f\n",
		float64(m.flushLatencyNsSum.Load())/1e9)
	fmt.Fprintf(&b, "# HELP ledger_gateway_uptime_seconds Process uptime.\n# TYPE ledger_gateway_uptime_seconds gauge\nledger_gateway_uptime_seconds %f\n",
		time.Since(m.startedAt).Seconds())
	m.mu.Lock()
	if len(m.rejectedByStatus) > 0 {
		fmt.Fprintf(&b, "# HELP ledger_gateway_transfers_rejected_total TB rejections by shard+status.\n# TYPE ledger_gateway_transfers_rejected_total counter\n")
		for k, v := range m.rejectedByStatus {
			parts := strings.SplitN(k, "|", 2)
			fmt.Fprintf(&b, "ledger_gateway_transfers_rejected_total{shard=%q,status=%q} %d\n", parts[0], parts[1], v)
		}
	}
	m.mu.Unlock()
	return b.String()
}
