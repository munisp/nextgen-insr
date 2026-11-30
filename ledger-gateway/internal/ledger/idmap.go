// Package ledger — deterministic string→u128 account id mapping.
//
// 2026-11-30 (W4-B): the platform's transfer contract (server/tbClient.ts)
// speaks STRING account ids ("platform-commission-pool", "float-42",
// "agent-commission-7"); TigerBeetle speaks u128. The gateway maps between
// them deterministically so every process computes the SAME u128 for the
// same string id, with no coordination and no mapping table:
//
//   - Well-known platform pools map to the same constants the Node client
//     documents (server/tbClient.ts TB_ACCOUNT, 1000000000000001..7).
//   - Everything else: first 16 bytes of SHA-256(id) as the u128 (TB byte
//     order via BytesToUint128). A collision would require a 128-bit
//     SHA-256 prefix collision — negligible — and would be deterministic
//     (same account), never a silent wrong-account transfer: account
//     creation is idempotent by id and the string id's tag is retained in
//     UserData128 for audit joins.
package ledger

import (
	"crypto/sha256"

	tb "github.com/tigerbeetle/tigerbeetle-go"
)

// wellKnownPools mirrors server/tbClient.ts TB_ACCOUNT constants (keep in
// sync — the dated comment there points here).
var wellKnownPools = map[string]uint64{
	"platform-float-pool":      1000000000000001,
	"platform-fee-pool":        1000000000000002,
	"platform-suspense":        1000000000000003,
	"platform-premium-pool":    1000000000000004,
	"platform-claims-reserve":  1000000000000005,
	"platform-commission-pool": 1000000000000006,
	"platform-reinsurance":     1000000000000007,
}

// u128FromHash takes the first 16 bytes of h as the u128 (TB byte order).
func u128FromHash(h [32]byte) tb.Uint128 {
	var b [16]byte
	copy(b[:], h[0:16])
	return tb.BytesToUint128(b)
}

// AccountID deterministically maps a string account id to a TB u128.
func AccountID(stringID string) tb.Uint128 {
	if v, ok := wellKnownPools[stringID]; ok {
		return tb.ToUint128(v)
	}
	return u128FromHash(sha256.Sum256([]byte(stringID)))
}

// TransferID deterministically maps a transfer ref to a TB u128 id, so a
// retried submission converges at the ledger (TB dedupes by id) even if the
// gateway process restarts between attempts.
func TransferID(ref string) tb.Uint128 {
	return u128FromHash(sha256.Sum256([]byte("transfer:" + ref)))
}

// UserDataTag is retained in account/transfer UserData128 for audit joins
// back to the string id (sha256 tail of "tag:"+id).
func UserDataTag(stringID string) tb.Uint128 {
	h := sha256.Sum256([]byte("tag:" + stringID))
	var b [16]byte
	copy(b[:], h[16:32])
	return tb.BytesToUint128(b)
}
