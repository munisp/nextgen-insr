package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

// Security regression tests (2026-10-03): the admin endpoints
// /api/v1/ussd/sessions and /api/v1/ussd/stats must be behind the same
// shared-secret gate as the telco callbacks (USSD_CALLBACK_TOKEN):
// fail-closed 503 when unconfigured, 401 on missing/invalid token, 200 with
// the correct token.

func setupAdminRouter() *gin.Engine {
	gin.SetMode(gin.TestMode)
	r := gin.New()
	r.GET("/api/v1/ussd/sessions", ussdCallbackAuth(), listActiveSessions)
	r.GET("/api/v1/ussd/stats", ussdCallbackAuth(), getUSSDStats)
	return r
}

func adminRequest(t *testing.T, tokenHeader string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/ussd/stats", nil)
	if tokenHeader != "" {
		req.Header.Set("X-Callback-Token", tokenHeader)
	}
	setupAdminRouter().ServeHTTP(rec, req)
	return rec
}

func TestAdminEndpointsFailClosedWhenTokenUnconfigured(t *testing.T) {
	t.Setenv("USSD_CALLBACK_TOKEN", "")
	if got := adminRequest(t, "anything").Code; got != http.StatusServiceUnavailable {
		t.Fatalf("unconfigured token must fail closed with 503, got %d", got)
	}
}

func TestAdminEndpointsRejectMissingToken(t *testing.T) {
	t.Setenv("USSD_CALLBACK_TOKEN", "s3cret")
	if got := adminRequest(t, "").Code; got != http.StatusUnauthorized {
		t.Fatalf("missing token must be 401, got %d", got)
	}
}

func TestAdminEndpointsRejectWrongToken(t *testing.T) {
	t.Setenv("USSD_CALLBACK_TOKEN", "s3cret")
	if got := adminRequest(t, "wrong").Code; got != http.StatusUnauthorized {
		t.Fatalf("wrong token must be 401, got %d", got)
	}
}

func TestAdminEndpointsAcceptCorrectToken(t *testing.T) {
	t.Setenv("USSD_CALLBACK_TOKEN", "s3cret")
	if got := adminRequest(t, "s3cret").Code; got != http.StatusOK {
		t.Fatalf("correct token must be 200, got %d", got)
	}
}

// 2026-12-01 (W8-B): tests for the REAL platform-backed USSD flows.
// The platform monolith is emulated with httptest servers (test-only double
// for an external service — the production code performs real HTTP calls).
// superjsonReply writes a tRPC superjson success envelope: result.data.json.
func superjsonReply(w http.ResponseWriter, payload map[string]any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"result": map[string]any{"data": map[string]any{"json": payload}},
	})
}

func superjsonError(w http.ResponseWriter, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusNotFound)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error": map[string]any{"json": map[string]any{"message": msg}},
	})
}

func TestMainMenuIncludesKycStatus(t *testing.T) {
	out := processUSSD("s1", "+2348012345678", "*123#", "")
	if !strings.Contains(out, "7. KYC Status") {
		t.Fatalf("main menu missing KYC Status option: %q", out)
	}
	// 2026-12-03 (W37): pay-per-trip cover menu entry.
	if !strings.Contains(out, "8. Pay-Per-Trip Cover") {
		t.Fatalf("main menu missing Pay-Per-Trip Cover option: %q", out)
	}
}

func TestPlatformFlowsFailLoudWhenUnconfigured(t *testing.T) {
	os.Unsetenv("PLATFORM_API_URL")
	os.Unsetenv("MONOLITH_SERVICE_TOKEN")
	for _, text := range []string{"1*POL-1", "3*POL-1", "7", "2*1*POL-1*desc*1000", "8*POL-1*3"} {
		out := processUSSD("s1", "+2348012345678", "*123#", text)
		if !strings.Contains(out, "temporarily unavailable") || !strings.Contains(out, "No action was performed") {
			t.Fatalf("text %q: expected fail-loud unavailable, got %q", text, out)
		}
	}
}

func TestPolicyStatusRealCall(t *testing.T) {
	var gotAuth, gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotPath = r.URL.Path
		superjsonReply(w, map[string]any{
			"policyNumber": "POL-1", "status": "active",
			"startDate": "2026-01-01", "endDate": "2027-01-01",
			"sumInsured": "5000000", "annualPremium": "15000",
		})
	}))
	defer srv.Close()
	os.Setenv("PLATFORM_API_URL", srv.URL)
	os.Setenv("MONOLITH_SERVICE_TOKEN", "tok")
	defer os.Unsetenv("PLATFORM_API_URL")
	defer os.Unsetenv("MONOLITH_SERVICE_TOKEN")

	out := processUSSD("s1", "+2348012345678", "*123#", "1*POL-1")
	if !strings.Contains(out, "Status: active") || !strings.Contains(out, "POL-1") {
		t.Fatalf("unexpected policy status output: %q", out)
	}
	if gotAuth != "Bearer tok" {
		t.Fatalf("missing/wrong service auth header: %q", gotAuth)
	}
	if gotPath != "/api/trpc/ussdChannel.policyStatus" {
		t.Fatalf("wrong procedure path: %q", gotPath)
	}
}

func TestKycStatusRealCall(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		superjsonReply(w, map[string]any{"status": "verified", "message": "Your KYC verification status: verified"})
	}))
	defer srv.Close()
	os.Setenv("PLATFORM_API_URL", srv.URL)
	os.Setenv("MONOLITH_SERVICE_TOKEN", "tok")
	defer os.Unsetenv("PLATFORM_API_URL")
	defer os.Unsetenv("MONOLITH_SERVICE_TOKEN")

	out := processUSSD("s1", "+2348012345678", "*123#", "7")
	if !strings.Contains(out, "verified") {
		t.Fatalf("unexpected kyc output: %q", out)
	}
}

func TestPayPremiumSendsSessionIdempotencyKey(t *testing.T) {
	var body map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&body)
		superjsonReply(w, map[string]any{
			"reference": "PAY-123", "amount": "15000", "currency": "NGN", "idempotent": false,
		})
	}))
	defer srv.Close()
	os.Setenv("PLATFORM_API_URL", srv.URL)
	os.Setenv("MONOLITH_SERVICE_TOKEN", "tok")
	defer os.Unsetenv("PLATFORM_API_URL")
	defer os.Unsetenv("MONOLITH_SERVICE_TOKEN")

	out := processUSSD("sess-42", "+2348012345678", "*123#", "3*POL-1")
	if !strings.Contains(out, "PAY-123") {
		t.Fatalf("unexpected pay output: %q", out)
	}
	input := body["json"].(map[string]any)
	if input["idempotencyKey"] != "ussd-sess-42" {
		t.Fatalf("idempotency key not session-derived: %v", input["idempotencyKey"])
	}
}

func TestFileClaimRealCallAndAmountGuard(t *testing.T) {
	var body map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&body)
		superjsonReply(w, map[string]any{"claimId": 9, "claimNumber": "CLM-ABC", "status": "submitted"})
	}))
	defer srv.Close()
	os.Setenv("PLATFORM_API_URL", srv.URL)
	os.Setenv("MONOLITH_SERVICE_TOKEN", "tok")
	defer os.Unsetenv("PLATFORM_API_URL")
	defer os.Unsetenv("MONOLITH_SERVICE_TOKEN")

	// Invalid amount → honest refusal, NO platform call.
	body = nil
	out := processUSSD("sess-1", "+2348012345678", "*123#", "2*1*POL-1*crash*notanumber")
	if !strings.Contains(out, "Claim NOT filed") {
		t.Fatalf("invalid amount should refuse, got %q", out)
	}
	if body != nil {
		t.Fatalf("platform must not be called with an invalid amount")
	}

	out = processUSSD("sess-1", "+2348012345678", "*123#", "2*1*POL-1*crash*25000")
	if !strings.Contains(out, "CLM-ABC") || !strings.Contains(out, "filed successfully") {
		t.Fatalf("unexpected claim output: %q", out)
	}
	input := body["json"].(map[string]any)
	if input["sessionId"] != "sess-1" || input["claimType"] != "Motor Accident" || input["claimedAmount"] != 25000.0 {
		t.Fatalf("wrong FNOL payload: %v", input)
	}
}

func TestPlatformErrorFailsLoud(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		superjsonError(w, "No member account is registered for this phone number")
	}))
	defer srv.Close()
	os.Setenv("PLATFORM_API_URL", srv.URL)
	os.Setenv("MONOLITH_SERVICE_TOKEN", "tok")
	defer os.Unsetenv("PLATFORM_API_URL")
	defer os.Unsetenv("MONOLITH_SERVICE_TOKEN")

	out := processUSSD("s1", "+2348012345678", "*123#", "1*POL-1")
	if !strings.Contains(out, "temporarily unavailable") || !strings.Contains(out, "No action was performed") {
		t.Fatalf("platform error must fail loud, got %q", out)
	}
}

func TestClaimFlowSteps(t *testing.T) {
	out := processUSSD("s1", "+2348012345678", "*123#", "2")
	if !strings.Contains(out, "Select claim type") {
		t.Fatalf("claim menu broken: %q", out)
	}
	out = processUSSD("s1", "+2348012345678", "*123#", "2*1")
	if !strings.Contains(out, "policy number") {
		t.Fatalf("claim step 2 broken: %q", out)
	}
	out = processUSSD("s1", "+2348012345678", "*123#", "2*1*POL-1")
	if !strings.Contains(out, "description") {
		t.Fatalf("claim step 3 broken: %q", out)
	}
	out = processUSSD("s1", "+2348012345678", "*123#", "2*1*POL-1*crash")
	if !strings.Contains(out, "claimed amount") {
		t.Fatalf("claim step 4 broken: %q", out)
	}
}
