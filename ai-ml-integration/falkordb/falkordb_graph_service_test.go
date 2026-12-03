package falkordb

import (
	"context"
	"testing"
)

// 2026-12-03 W31: Cypher injection attempt tests.
// These verify that malicious inputs are rejected at the boundary BEFORE
// reaching FalkorDB, regardless of whether FalkorDB itself is available.

func TestValidateID(t *testing.T) {
	good := []string{"cust-001", "POL_123", "CLM:456", "usr.789", "a-b_c"}
	for _, id := range good {
		if err := validateID(id); err != nil {
			t.Errorf("validateID(%q) unexpected error: %v", id, err)
		}
	}

	bad := []string{
		"",                           // empty
		"' OR '1'='1",               // SQL/Cypher injection
		"'; DROP ALL; --",           // destructive payload
		"foo bar",                    // space
		"foo\nbar",                   // newline
		`foo"bar`,                    // quote
	}
	for _, id := range bad {
		if err := validateID(id); err == nil {
			t.Errorf("validateID(%q) expected error, got nil", id)
		}
	}
}

func TestValidateLabel(t *testing.T) {
	good := []string{"Customer", "Claim", "Policy", "Agent_01"}
	for _, l := range good {
		if err := validateLabel(l); err != nil {
			t.Errorf("validateLabel(%q) unexpected error: %v", l, err)
		}
	}

	bad := []string{
		"Customer`",                  // backtick
		"Claim:Drop",                 // colon
		"Policy OR 1=1",              // space + logic
		"",                           // empty
		"123Label",                   // starts with digit
	}
	for _, l := range bad {
		if err := validateLabel(l); err == nil {
			t.Errorf("validateLabel(%q) expected error, got nil", l)
		}
	}
}

func TestValidateRelType(t *testing.T) {
	good := []string{"HAS_POLICY", "RELATED_TO", "FILED_BY", "CLAIM_ON"}
	for _, r := range good {
		if err := validateRelType(r); err != nil {
			t.Errorf("validateRelType(%q) unexpected error: %v", r, err)
		}
	}

	bad := []string{
		"has_policy",                 // lowercase
		"REL OR 1=1",                 // space + logic
		"",                           // empty
		"123REL",                     // starts with digit
	}
	for _, r := range bad {
		if err := validateRelType(r); err == nil {
			t.Errorf("validateRelType(%q) expected error, got nil", r)
		}
	}
}

func TestCreateCustomerNode_RejectsInjection(t *testing.T) {
	// No live FalkorDB needed — validateID should reject before query.
	client := &FalkorDBClient{}
	ctx := context.Background()
	malicious := map[string]interface{}{
		"customer_id": "' OR '1'='1",
		"name":        "Eve",
		"segment":     "vip",
		"risk_score":  0.5,
	}
	err := client.CreateCustomerNode(ctx, malicious)
	if err == nil {
		t.Fatal("expected error for malicious customer_id")
	}
}

func TestCreateRelationship_RejectsBadRelType(t *testing.T) {
	client := &FalkorDBClient{}
	ctx := context.Background()
	err := client.CreateRelationship(ctx, "CUST-001", "CUST-002", "DROP ALL", nil)
	if err == nil {
		t.Fatal("expected error for malicious relationship type")
	}
}

func TestFindShortestPath_RejectsInjection(t *testing.T) {
	client := &FalkorDBClient{}
	ctx := context.Background()
	_, err := client.FindShortestPath(ctx, "'; MATCH (n) DELETE n; --", "CUST-002", 3)
	if err == nil {
		t.Fatal("expected error for malicious source_id")
	}
}
