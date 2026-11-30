// registry.go — in-process ref registry (W4-B item 1, 2026-11-30).
//
// Mirrors the dedupe semantics of server/tbClient.ts's durable PG
// registry: same ref + same payload → replay the recorded outcome; same
// ref + DIFFERENT payload → conflict (HTTP 409), never a silent
// re-execution.
//
// Honest scope: this is the IN-PROCESS layer (fast path, per gateway
// instance). It is NOT the durable registry — tbClient.ts keeps its PG
// tb_idempotency_registry when routing through the gateway (the gateway
// path passes the same deterministic refs). The last line of defense is
// the ledger itself: deterministic transfer ids make TB return
// TransferExists (identical) or TransferExistsWithDifferent* (conflict).
package ledger

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"sync"
	"time"
)

// PayloadHash is the canonical fingerprint of a transfer's money fields
// (same fields as tbClient.ts tbPayloadHash).
func PayloadHash(req TransferRequest) string {
	h := sha256.Sum256([]byte(JSONCanonical(req)))
	return hex.EncodeToString(h[:])
}

// JSONCanonical marshals the dedupe-relevant fields deterministically.
func JSONCanonical(req TransferRequest) string {
	b, _ := json.Marshal(struct {
		D string `json:"debitAccountId"`
		C string `json:"creditAccountId"`
		A uint64 `json:"amount"`
		L uint32 `json:"ledger"`
		K uint16 `json:"code"`
		R string `json:"ref"`
	}{req.DebitAccountID, req.CreditAccountID, req.Amount, req.Ledger, req.Code, req.Ref})
	return string(b)
}

type registryEntry struct {
	hash      string
	outcome   TransferOutcome
	expiresAt time.Time
}

// RefRegistry is a bounded in-memory registry (TTL + max entries).
type RefRegistry struct {
	mu      sync.Mutex
	entries map[string]*registryEntry
	ttl     time.Duration
	max     int
}

func NewRefRegistry(ttl time.Duration, max int) *RefRegistry {
	return &RefRegistry{entries: make(map[string]*registryEntry), ttl: ttl, max: max}
}

// Check returns (outcome, true) on a same-payload replay, (zero, false)
// on a miss, and an error on a payload conflict.
func (r *RefRegistry) Check(ref string, hash string) (TransferOutcome, bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	e, ok := r.entries[ref]
	if !ok || time.Now().After(e.expiresAt) {
		return TransferOutcome{}, false, nil
	}
	if e.hash != hash {
		return TransferOutcome{}, false, &RefConflictError{Ref: ref}
	}
	return e.outcome, true, nil
}

// Record stores the outcome for a ref (same-payload only; conflict
// detection happens in Check).
func (r *RefRegistry) Record(ref, hash string, outcome TransferOutcome) {
	r.mu.Lock()
	defer r.mu.Unlock()
	// Bounded: evict expired first, then one arbitrary entry under
	// pressure (documented: approximate, not exact LRU).
	if len(r.entries) >= r.max {
		now := time.Now()
		for k, e := range r.entries {
			if now.After(e.expiresAt) {
				delete(r.entries, k)
			}
		}
		if len(r.entries) >= r.max {
			for k := range r.entries {
				delete(r.entries, k)
				break
			}
		}
	}
	r.entries[ref] = &registryEntry{hash: hash, outcome: outcome, expiresAt: time.Now().Add(r.ttl)}
}

// RefConflictError is a same-ref/different-payload idempotency conflict.
type RefConflictError struct{ Ref string }

func (e *RefConflictError) Error() string {
	return "transfer ref '" + e.Ref + "' was already used with a different payload (accounts/amount). Refusing to re-execute."
}
