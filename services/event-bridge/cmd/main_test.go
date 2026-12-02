package main

import "testing"

func TestDedupeKeyString(t *testing.T) {
	k := DedupeKey{Topic: "claims.events", Partition: 2, Offset: 42}
	want := "claims.events:2:42"
	if got := k.String(); got != want {
		t.Errorf("String() = %q, want %q", got, want)
	}
}

func TestDedupeKeyHash(t *testing.T) {
	k1 := DedupeKey{Topic: "claims.events", Partition: 2, Offset: 42}
	k2 := DedupeKey{Topic: "claims.events", Partition: 2, Offset: 42}
	k3 := DedupeKey{Topic: "claims.events", Partition: 2, Offset: 43}
	if k1.Hash() != k2.Hash() {
		t.Error("same key should produce same hash")
	}
	if k1.Hash() == k3.Hash() {
		t.Error("different key should produce different hash")
	}
}

func TestDedupeKeyHashUnique(t *testing.T) {
	keys := []DedupeKey{
		{Topic: "a", Partition: 0, Offset: 0},
		{Topic: "a", Partition: 0, Offset: 1},
		{Topic: "a", Partition: 1, Offset: 0},
		{Topic: "b", Partition: 0, Offset: 0},
	}
	seen := make(map[string]bool)
	for _, k := range keys {
		h := k.Hash()
		if seen[h] {
			t.Errorf("hash collision for %v", k)
		}
		seen[h] = true
	}
}
