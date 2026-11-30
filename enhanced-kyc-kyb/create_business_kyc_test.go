package main

// 2026-12-01 (W7-A, fix2 / B3): regression tests for the KYB CREATE path.
// Verifier-proven in fix1 review: POST /api/v1/kyc/business was DEAD at
// runtime — models.BusinessKYC mapped Directors ([]DirectorInfo) and
// Financials (BusinessFinancials) onto text columns with no serializer, so
// GORM bound the raw struct on Create (zero values included) and every
// insert failed on any real database. The fix is `serializer:json` on both
// fields (models/kyc.go). These tests pin the contract through the REAL
// store against a REAL in-memory database — no mocks:
//   - create with populated Directors+Financials → success
//   - read back → both fields round-trip exactly
//   - create with zero-value Directors+Financials → also succeeds

import (
	"testing"

	"github.com/insureportal/enhanced_kyc_kyb/models"
)

func TestCreateBusinessKYCPopulatedRoundTrip(t *testing.T) {
	h, _ := newReviewTestHandler(t)

	rec := models.BusinessKYC{
		CustomerID:  "cust-create-populated",
		RCNumber:    "RC123456",
		CompanyName: "Populated Corp",
		Industry:    "fintech",
		Address:     "1 Marina, Lagos",
		Directors: []models.DirectorInfo{
			{Name: "Adaeze Wizard", IDNumber: "12345678901", PEPMatch: false},
			{Name: "Babatunde Wizard", IDNumber: "10987654321", PEPMatch: true},
		},
		Financials: models.BusinessFinancials{
			AnnualRevenue: 250000000,
			Currency:      "NGN",
		},
		Status: models.UnderReview,
	}
	if err := h.store.CreateBusinessKYC(&rec); err != nil {
		t.Fatalf("create populated: %v", err)
	}

	got, err := h.store.GetBusinessKYC("cust-create-populated")
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	if len(got.Directors) != 2 {
		t.Fatalf("directors round-trip: got %d, want 2", len(got.Directors))
	}
	if got.Directors[0].Name != "Adaeze Wizard" || got.Directors[0].IDNumber != "12345678901" {
		t.Fatalf("director[0] round-trip mismatch: %+v", got.Directors[0])
	}
	if !got.Directors[1].PEPMatch {
		t.Fatalf("director[1].PEPMatch round-trip mismatch: %+v", got.Directors[1])
	}
	if got.Financials.AnnualRevenue != 250000000 || got.Financials.Currency != "NGN" {
		t.Fatalf("financials round-trip mismatch: %+v", got.Financials)
	}
	if got.Status != models.UnderReview {
		t.Fatalf("status round-trip: got %q, want %q", got.Status, models.UnderReview)
	}
}

func TestCreateBusinessKYCZeroValueSucceeds(t *testing.T) {
	h, _ := newReviewTestHandler(t)

	// Zero-value Directors (nil slice) and Financials (zero struct) — this
	// exact shape is what killed the create path pre-fix2.
	rec := models.BusinessKYC{
		CustomerID:  "cust-create-zero",
		CompanyName: "Zero Corp",
		Status:      models.UnderReview,
	}
	if err := h.store.CreateBusinessKYC(&rec); err != nil {
		t.Fatalf("create zero-value: %v", err)
	}
	got, err := h.store.GetBusinessKYC("cust-create-zero")
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	if len(got.Directors) != 0 {
		t.Fatalf("directors: got %d, want 0", len(got.Directors))
	}
	if got.Financials.AnnualRevenue != 0 || got.Financials.Currency != "" {
		t.Fatalf("financials: got %+v, want zero value", got.Financials)
	}
}

func TestSubmitBusinessKYCCreatePathPersistsViaStore(t *testing.T) {
	h, _ := newReviewTestHandler(t)

	// Mirrors exactly what submitBusinessKYC (main.go) persists on the
	// non-registry path: a record whose Directors come from the request and
	// whose Financials stay zero-value. Pre-fix2 this INSERT always failed.
	rec := models.BusinessKYC{
		CustomerID:  "cust-create-handler-shape",
		RCNumber:    "RC999999",
		CompanyName: "Handler Shape Corp",
		Industry:    "insurance",
		Address:     "2 Broad St, Lagos",
		Directors: []models.DirectorInfo{
			{Name: "Director One", IDNumber: "55555555555"},
		},
		Status: models.UnderReview,
	}
	if err := h.store.CreateBusinessKYC(&rec); err != nil {
		t.Fatalf("create handler-shape: %v", err)
	}
	got, err := h.store.GetBusinessKYC("cust-create-handler-shape")
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	if len(got.Directors) != 1 || got.Directors[0].IDNumber != "55555555555" {
		t.Fatalf("directors round-trip mismatch: %+v", got.Directors)
	}
}
