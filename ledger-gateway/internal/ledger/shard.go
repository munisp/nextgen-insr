// shard.go — shard routing seam (W4-B item 2, 2026-11-30).
//
// DESIGN SEAM ONLY — no data is split in this wave. The ShardRouter maps a
// string account id to a TB cluster endpoint from a CONFIG-DRIVEN map
// (SHARD_MAP_JSON). With no map configured, every account routes to shard
// "default" — the current single-cluster behavior, zero behavior change.
//
// Shard keys are ACCOUNT-CLASS PREFIXES (see docs/tb-sharding.md):
// "float-" (agent float accounts), "agent-commission-", "platform-",
// everything else → "default". When a second cluster is provisioned, the
// operator sets e.g.
//
//	SHARD_MAP_JSON={"float-":"tb-shard1:3000","agent-commission-":"tb-shard1:3000","default":"tb-shard0:3000"}
//
// and ONLY NEW accounts on those prefixes land on the new cluster (TB
// accounts cannot migrate; docs/tb-sharding.md covers the honest
// cutover plan). Cross-cluster transfers (debit on one cluster, credit on
// another) are REJECTED fail-closed — TB has no cross-cluster atomicity;
// the doc covers the two-hop saga plan for those.
package ledger

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

// ShardMap maps account-id prefixes to TB cluster address lists.
type ShardMap map[string]string // prefix -> comma-separated addresses

// ParseShardMap parses SHARD_MAP_JSON ({"prefix":"addr1,addr2"}).
// Empty input → nil (single-shard default).
func ParseShardMap(raw string) (ShardMap, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, nil
	}
	var m ShardMap
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		return nil, fmt.Errorf("SHARD_MAP_JSON: %w", err)
	}
	if _, ok := m["default"]; !ok {
		return nil, fmt.Errorf("SHARD_MAP_JSON must contain a \"default\" entry")
	}
	return m, nil
}

// prefixes sorted longest-first so "agent-commission-" wins over "agent-".
func (m ShardMap) prefixes() []string {
	ps := make([]string, 0, len(m))
	for p := range m {
		if p != "default" {
			ps = append(ps, p)
		}
	}
	sort.Slice(ps, func(i, j int) bool { return len(ps[i]) > len(ps[j]) })
	return ps
}

// Route returns the shard key for an account id.
func (m ShardMap) Route(accountID string) string {
	if m == nil {
		return "default"
	}
	for _, p := range m.prefixes() {
		if strings.HasPrefix(accountID, p) {
			return p
		}
	}
	return "default"
}

// Addresses returns the cluster addresses for a shard key.
func (m ShardMap) Addresses(shardKey string) ([]string, error) {
	if m == nil {
		return nil, fmt.Errorf("no shard map configured (single-shard default)")
	}
	raw, ok := m[shardKey]
	if !ok {
		return nil, fmt.Errorf("no cluster configured for shard %q", shardKey)
	}
	parts := strings.Split(raw, ",")
	for i := range parts {
		parts[i] = strings.TrimSpace(parts[i])
	}
	return parts, nil
}

// SameCluster reports whether a debit/credit pair lands on ONE cluster —
// the atomicity boundary. Two different shard KEYS may map to the same
// cluster (addresses), and transfers between them are fine; only a real
// address difference is cross-cluster. Nil map: everything is one
// cluster (current behavior).
func (m ShardMap) SameCluster(debitID, creditID string) bool {
	return m.ClusterKey(m.Route(debitID)) == m.ClusterKey(m.Route(creditID))
}

// ClusterKey collapses a shard key to its cluster identity (the address
// list); the nil map is a single implicit cluster.
func (m ShardMap) ClusterKey(shardKey string) string {
	if m == nil {
		return "default"
	}
	addrs, err := m.Addresses(shardKey)
	if err != nil {
		return "unknown:" + shardKey
	}
	return strings.Join(addrs, ",")
}
