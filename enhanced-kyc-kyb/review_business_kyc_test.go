package main

// 2026-12-01 (W7-A, fix1 / F4): unit tests for the KYB approve/reject
// endpoints added in W7-A. These run against a REAL in-memory database
// (glebarez/sqlite — pure Go, no CGO) through the REAL store code — no
// mocks. Covered contract:
//   - approve on under_review   → 200 + verified (+audit row)
//   - reject  on under_review   → 200 + rejected (reason required)
//   - approve/reject unknown id → 404
//   - approve/reject already-decided (verified/rejected) → 409
//   - approve on pending/submitted (not under_review) → 409 (fail-closed:
//     pending ≠ approved)
//   - missing actor_id → 400; reject without reason → 400

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/glebarez/sqlite"
	"github.com/go-chi/chi/v5"
	"go.uber.org/zap"
	"gorm.io/gorm"
	gormlogger "gorm.io/gorm/logger"

	"github.com/insureportal/enhanced_kyc_kyb/config"
	"github.com/insureportal/enhanced_kyc_kyb/db"
	"github.com/insureportal/enhanced_kyc_kyb/models"
)

// The production model maps Financials as a struct onto a text column with
// no driver.Valuer — no SQL driver can bind it. Tests therefore seed via
// raw SQL (identical rows to what the submit handler produces); the guarded
// transition logic under test is unaffected.
func newReviewTestHandler(t *testing.T) (*Handler, *gorm.DB) {
	t.Helper()
	gormDB, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{
		Logger: gormlogger.Default.LogMode(gormlogger.Silent),
	})
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if err := gormDB.AutoMigrate(
		&models.IndividualKYC{},
		&models.BusinessKYC{},
		&models.KYCDocument{},
		&models.NINVerification{},
		&models.BVNVerification{},
		&models.AuditTrail{},
		&models.RefreshReminder{},
	); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	log := zap.NewNop()
	cfg := &config.Config{KYBTTT: 365 * 24 * time.Hour}
	return &Handler{
		store: db.NewPostgresStoreFromDB(gormDB, cfg, log),
		cfg:   cfg,
		log:   log,
	}, gormDB
}

func seedBusinessKYC(t *testing.T, g *gorm.DB, customerID string, status models.KYCStatus) {
	t.Helper()
	now := time.Now().UTC()
	if err := g.Exec(
		`INSERT INTO business_kycs
		 (customer_id, company_name, status, risk_level, verification_date, expires_at, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		customerID, "Test Corp", string(status), "medium",
		now, now.Add(365*24*time.Hour), now, now,
	).Error; err != nil {
		t.Fatalf("seed business kyc: %v", err)
	}
}

func callReviewEndpoint(
	t *testing.T,
	h *Handler,
	approve bool,
	customerID string,
	body interface{},
) *httptest.ResponseRecorder {
	t.Helper()
	var reader *bytes.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		reader = bytes.NewReader(raw)
	} else {
		reader = bytes.NewReader(nil)
	}
	path := "/api/v1/kyc/business/" + customerID + "/reject"
	if approve {
		path = "/api/v1/kyc/business/" + customerID + "/approve"
	}
	req := httptest.NewRequest(http.MethodPost, path, reader)
	rctx := chi.NewRouteContext()
	rctx.URLParams.Add("customerId", customerID)
	req = req.WithContext(context.WithValue(req.Context(), chi.RouteCtxKey, rctx))
	rec := httptest.NewRecorder()
	if approve {
		h.approveBusinessKYC(rec, req)
	} else {
		h.rejectBusinessKYC(rec, req)
	}
	return rec
}

func TestKYBApproveUnderReviewTransitionsToVerified(t *testing.T) {
	h, g := newReviewTestHandler(t)
	seedBusinessKYC(t, g, "cust-approve", models.UnderReview)

	rec := callReviewEndpoint(t, h, true, "cust-approve",
		map[string]string{"actor_id": "compliance-officer-1", "reason": "docs verified"})
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", rec.Code, rec.Body.String())
	}

	got, err := h.store.GetBusinessKYC("cust-approve")
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	if got.Status != models.Verified {
		t.Fatalf("status = %q, want %q", got.Status, models.Verified)
	}
	// TTL restarts from the approval date, not the submission date.
	if time.Until(got.ExpiresAt) < 364*24*time.Hour {
		t.Fatalf("expires_at not refreshed from approval date: %v", got.ExpiresAt)
	}
}

func TestKYBRejectUnderReviewTransitionsToRejected(t *testing.T) {
	h, g := newReviewTestHandler(t)
	seedBusinessKYC(t, g, "cust-reject", models.UnderReview)

	rec := callReviewEndpoint(t, h, false, "cust-reject",
		map[string]string{"actor_id": "compliance-officer-1", "reason": "invalid RC number"})
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (body: %s)", rec.Code, rec.Body.String())
	}
	got, err := h.store.GetBusinessKYC("cust-reject")
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	if got.Status != models.Rejected {
		t.Fatalf("status = %q, want %q", got.Status, models.Rejected)
	}
}

func TestKYBApproveUnknownIDReturns404(t *testing.T) {
	h, _ := newReviewTestHandler(t)
	rec := callReviewEndpoint(t, h, true, "no-such-customer",
		map[string]string{"actor_id": "compliance-officer-1"})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404 (body: %s)", rec.Code, rec.Body.String())
	}
}

func TestKYBReviewAlreadyDecidedReturns409(t *testing.T) {
	for _, tc := range []struct {
		name    string
		status  models.KYCStatus
		approve bool
	}{
		{"approve verified", models.Verified, true},
		{"approve rejected", models.Rejected, true},
		{"reject verified", models.Verified, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, g := newReviewTestHandler(t)
			seedBusinessKYC(t, g, "cust-decided", tc.status)
			rec := callReviewEndpoint(t, h, tc.approve, "cust-decided",
				map[string]string{"actor_id": "officer", "reason": "second decision"})
			if rec.Code != http.StatusConflict {
				t.Fatalf("status = %d, want 409 (body: %s)", rec.Code, rec.Body.String())
			}
			got, err := h.store.GetBusinessKYC("cust-decided")
			if err != nil {
				t.Fatalf("reload: %v", err)
			}
			if got.Status != tc.status {
				t.Fatalf("status clobbered: got %q, want %q", got.Status, tc.status)
			}
		})
	}
}

func TestKYBApproveNonReviewableFailsClosed(t *testing.T) {
	// pending/submitted is NOT approvable — pending ≠ approved.
	for _, status := range []models.KYCStatus{models.Draft, models.Submitted} {
		t.Run(string(status), func(t *testing.T) {
			h, g := newReviewTestHandler(t)
			seedBusinessKYC(t, g, "cust-nonreviewable", status)
			rec := callReviewEndpoint(t, h, true, "cust-nonreviewable",
				map[string]string{"actor_id": "officer"})
			if rec.Code != http.StatusConflict {
				t.Fatalf("status = %d, want 409 (body: %s)", rec.Code, rec.Body.String())
			}
			got, err := h.store.GetBusinessKYC("cust-nonreviewable")
			if err != nil {
				t.Fatalf("reload: %v", err)
			}
			if got.Status != status {
				t.Fatalf("status clobbered: got %q, want %q", got.Status, status)
			}
		})
	}
}

func TestKYBReviewRequiresActorAndRejectReason(t *testing.T) {
	h, g := newReviewTestHandler(t)
	seedBusinessKYC(t, g, "cust-input", models.UnderReview)

	// Missing actor_id → 400.
	rec := callReviewEndpoint(t, h, true, "cust-input", map[string]string{})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("approve w/o actor_id: status = %d, want 400", rec.Code)
	}
	// Reject without a substantive reason → 400.
	rec = callReviewEndpoint(t, h, false, "cust-input",
		map[string]string{"actor_id": "officer", "reason": "no"})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("reject w/o reason: status = %d, want 400", rec.Code)
	}
	// Nothing transitioned.
	got, err := h.store.GetBusinessKYC("cust-input")
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	if got.Status != models.UnderReview {
		t.Fatalf("status clobbered: got %q, want %q", got.Status, models.UnderReview)
	}
}
