package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/gin-gonic/gin"
)

// USSDSession represents an active USSD session
type USSDSession struct {
	SessionID    string            `json:"sessionId"`
	PhoneNumber  string            `json:"phoneNumber"`
	ServiceCode  string            `json:"serviceCode"`
	Text         string            `json:"text"`
	State        string            `json:"state"`
	Data         map[string]string `json:"data"`
	CreatedAt    time.Time         `json:"createdAt"`
	LastActivity time.Time         `json:"lastActivity"`
}

// Menu represents a USSD menu structure
type Menu struct {
	Title   string
	Options []MenuOption
}

type MenuOption struct {
	Key     string
	Label   string
	Handler func(session *USSDSession, input string) string
}

// sessionRegistry tracks real USSD sessions in process memory so the admin
// session/stats endpoints report measured data (honestly labeled
// "since process start") instead of fabricated constants.
type sessionRegistry struct {
	mu        sync.Mutex
	sessions  map[string]*USSDSession
	total     int64
	completed int64
	flows     map[string]int64
	startedAt time.Time
}

var registry = &sessionRegistry{
	sessions:  make(map[string]*USSDSession),
	flows:     make(map[string]int64),
	startedAt: time.Now(),
}

// activeWindow is how long since the last interaction a session counts as active.
const activeWindow = 3 * time.Minute

// sessionTimeout is when an idle session is expired by cleanup.
const sessionTimeout = activeWindow

// expireStaleSessions deletes sessions idle past sessionTimeout. Runs both
// opportunistically (inside record) and on a background ticker, so a session
// that the telco abandons without "END" is always expired eventually.
func (r *sessionRegistry) expireStaleSessions() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	cutoff := time.Now().Add(-sessionTimeout)
	expired := 0
	for id, sess := range r.sessions {
		lastSeen, err := time.Parse(time.RFC3339, sess.Data["last_seen"])
		if (err != nil && sess.LastActivity.Before(cutoff)) || (err == nil && lastSeen.Before(cutoff)) {
			delete(r.sessions, id)
			expired++
		}
	}
	return expired
}

func (r *sessionRegistry) record(sessionID, phoneNumber, serviceCode, text string, completed bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	s, ok := r.sessions[sessionID]
	if !ok {
		s = &USSDSession{SessionID: sessionID, PhoneNumber: phoneNumber, ServiceCode: serviceCode, CreatedAt: time.Now(), Data: map[string]string{}}
		r.sessions[sessionID] = s
		r.total++
	}
	s.Text = text
	s.Data["last_seen"] = time.Now().Format(time.RFC3339)
	if completed {
		r.completed++
	}
	// Flow attribution by first menu choice (only when the session starts).
	if len(text) >= 1 && !ok {
		switch text[:1] {
		case "1":
			r.flows["policy_status"]++
		case "2":
			r.flows["file_claim"]++
		case "3":
			r.flows["pay_premium"]++
		case "4":
			r.flows["get_quote"]++
		case "5":
			r.flows["wallet_balance"]++
		case "6":
			r.flows["contact_support"]++
		case "7":
			r.flows["kyc_status"]++
		case "8":
			r.flows["usage_cover"]++
		}
	}
	// opportunistic session cleanup: expire stale sessions under memory pressure
	if len(r.sessions) > 10000 {
		// inline expire (lock already held — same rules as expireStaleSessions)
		cutoff := time.Now().Add(-sessionTimeout)
		for id, sess := range r.sessions {
			lastSeen, err := time.Parse(time.RFC3339, sess.Data["last_seen"])
			if err != nil || lastSeen.Before(cutoff) {
				delete(r.sessions, id)
			}
		}
	}
}

func (r *sessionRegistry) snapshot() (total, active, completed int64, topFlows []string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	cutoff := time.Now().Add(-activeWindow)
	for _, sess := range r.sessions {
		if lastSeen, err := time.Parse(time.RFC3339, sess.Data["last_seen"]); err == nil && lastSeen.After(cutoff) {
			active++
		}
	}
	for name, count := range r.flows {
		if count > 0 {
			topFlows = append(topFlows, name)
		}
	}
	return r.total, active, r.completed, topFlows
}

func main() {
	router := gin.New()
	router.Use(gin.Recovery())

	// USSD callback endpoint (AfricasTalking/Hubtel format).
	// DD-TSSEC (A7-16): telco callbacks were completely unauthenticated —
	// anyone who could reach this port could inject/drive USSD sessions as
	// any phone number. Callbacks now require a shared-secret token, and an
	// unconfigured token fails CLOSED (503) rather than accepting traffic.
	router.POST("/ussd/callback", ussdCallbackAuth(), handleUSSDCallback)
	router.POST("/ussd/africastalking", ussdCallbackAuth(), handleUSSDCallback)

	// Admin endpoints
	router.GET("/health", func(c *gin.Context) {
		c.JSON(200, gin.H{"status": "healthy", "service": "ussd-gateway"})
	})
	// Security (2026-10-03): these admin endpoints expose active session data
	// and stats but were unauthenticated. They now reuse the exact callback
	// shared-secret check (ussdCallbackAuth / USSD_CALLBACK_TOKEN, DD-TSSEC
	// A7-16): fail-closed 503 when unconfigured, 401 on missing/invalid token.
	router.GET("/api/v1/ussd/sessions", ussdCallbackAuth(), listActiveSessions)
	router.GET("/api/v1/ussd/stats", ussdCallbackAuth(), getUSSDStats)

	port := os.Getenv("PORT")
	if port == "" {
		port = "8082"
	}

	srv := &http.Server{Addr: ":" + port, Handler: router, ReadTimeout: 10 * time.Second, WriteTimeout: 30 * time.Second}

	// background session cleanup: expire idle sessions every minute
	go func() {
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for range ticker.C {
			if n := registry.expireStaleSessions(); n > 0 {
				log.Printf("session cleanup: expired %d idle sessions (timeout %s)", n, sessionTimeout)
			}
		}
	}()

	go func() {
		log.Printf("ussd-gateway service starting on :%s", port)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("listen error: %v", err)
		}
	}()

	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)
	<-quit

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = srv.Shutdown(ctx)
}

// ussdCallbackAuth authenticates telco callback requests with a shared-secret
// token (X-Callback-Token header, e.g. injected by an edge proxy after
// source-IP allowlisting). Fail-closed: when USSD_CALLBACK_TOKEN is not
// configured every callback is rejected with 503 — unauthenticated session
// injection is never silently accepted.
func ussdCallbackAuth() gin.HandlerFunc {
	return func(c *gin.Context) {
		token := os.Getenv("USSD_CALLBACK_TOKEN")
		if token == "" {
			log.Printf("[SECURITY] USSD_CALLBACK_TOKEN not configured — rejecting USSD callback (fail-closed)")
			c.AbortWithStatus(http.StatusServiceUnavailable)
			return
		}
		provided := c.GetHeader("X-Callback-Token")
		if provided == "" || subtle.ConstantTimeCompare([]byte(provided), []byte(token)) != 1 {
			c.AbortWithStatus(http.StatusUnauthorized)
			return
		}
		c.Next()
	}
}

func handleUSSDCallback(c *gin.Context) {
	sessionID := c.PostForm("sessionId")
	phoneNumber := c.PostForm("phoneNumber")
	serviceCode := c.PostForm("serviceCode")
	text := c.PostForm("text")

	if sessionID == "" || phoneNumber == "" {
		c.String(http.StatusBadRequest, "END Invalid request")
		return
	}

	response := processUSSD(sessionID, phoneNumber, serviceCode, text)
	registry.record(sessionID, phoneNumber, serviceCode, text, len(response) >= 3 && response[:3] == "END")
	c.String(http.StatusOK, response)
}

func processUSSD(sessionID, phoneNumber, serviceCode, text string) string {
	switch {
	case text == "":
		return `CON Welcome to InsurePortal
1. Check Policy Status
2. File a Claim
3. Pay Premium
4. Get a Quote
5. Check Wallet Balance
6. Contact Support
7. KYC Status
8. Pay-Per-Trip Cover`

	case text == "1":
		return `CON Enter your policy number:
(e.g., POL-2024-001234)`

	case text == "2":
		return `CON Select claim type:
1. Motor Accident
2. Health/Medical
3. Property Damage
4. Travel
5. Life Insurance`

	case text == "3":
		return `CON Pay Premium
Enter your policy number:`
	// 2026-12-01 (W8-B): REAL premium initiation via the platform monolith
	// (ussdChannel.payPremium → memberPayments.initiatePremiumPayment).
	// Idempotency key is derived from the USSD session id, so telco retries
	// reuse the same payment reference. USSD only INITIATES — checkout
	// completes in the member portal/app.
	case len(text) > 2 && text[:2] == "3*" && countFields(text) == 2:
		return ussdPayPremium(sessionID, phoneNumber, lastField(text))

	// 2026-12-03 (W37): USSD pay-per-trip / day-cover activation. The gateway
	// never prices the cover — it forwards to ussdChannel.activateUsageCover
	// which delegates to usageCover.activateCover (engine-priced server-side,
	// ownership proof, idempotent via "ussd-"+sessionID). Fail-loud END on
	// any platform error; no balances or premiums are invented here.
	case text == "8":
		return `CON Pay-Per-Trip Cover
Enter your policy number:`
	case len(text) > 2 && text[:2] == "8*" && countFields(text) == 2:
		return `CON Pay-Per-Trip Cover
Enter number of days (1-30):`
	case len(text) > 2 && text[:2] == "8*" && countFields(text) == 3:
		parts := splitFields(text)
		return ussdActivateUsageCover(sessionID, phoneNumber, parts[1], parts[2])

	case text == "4":
		return `CON Select insurance type:
1. Motor (from ₦15,000/yr)
2. Health (from ₦25,000/yr)
3. Life (from ₦10,000/yr)
4. Travel (from ₦5,000/trip)
5. Property (from ₦20,000/yr)`

	// Wallet transaction flows (cash_in, cash_out, balance, transfer).
	// Every operation is a REAL call to the platform wallet API
	// (WALLET_API_URL); without it, each flow fails loud instead of
	// inventing balances or confirmations.
	case text == "5":
		return `CON Wallet Transactions:
1. Cash In (cash_in)
2. Cash Out (cash_out)
3. Balance Enquiry (balance)
4. Transfer (transfer)
0. Back`

	case text == "5*1":
		return "CON Cash In\nEnter amount (NGN):"
	case len(text) > 4 && text[:4] == "5*1*":
		return walletTx(phoneNumber, "cash_in", text[4:], "")

	case text == "5*2":
		return "CON Cash Out\nEnter amount (NGN):"
	case len(text) > 4 && text[:4] == "5*2*":
		return walletTx(phoneNumber, "cash_out", text[4:], "")

	case text == "5*3":
		return walletTx(phoneNumber, "balance", "", "")

	case text == "5*4":
		return "CON Transfer\nEnter recipient phone number:"
	case len(text) > 4 && text[:4] == "5*4*" && countFields(text) == 3:
		return "CON Transfer to " + lastField(text) + "\nEnter amount (NGN):"
	case len(text) > 4 && text[:4] == "5*4*" && countFields(text) == 4:
		parts := splitFields(text)
		return walletTx(phoneNumber, "transfer", parts[3], parts[2])

	// 2026-12-01 (W8-B): REAL KYC status via the platform monolith
	// (ussdChannel.kycStatus — honest "none" when no session exists).
	case text == "7":
		return ussdKycStatus(phoneNumber)

	case text == "6":
		return "END Contact InsurePortal Support:\nPhone: 0800-INSURE (0800-467873)\nWhatsApp: +234 800 123 4567\nEmail: support@insureportal.ng"

	// 2026-12-01 (W8-B): REAL policy status via the platform monolith
	// (ussdChannel.policyStatus — phone-bound member resolution + ownership
	// proof server-side). Fail-loud on any platform error.
	case len(text) > 2 && text[:2] == "1*" && countFields(text) == 2:
		return ussdPolicyStatus(phoneNumber, lastField(text))

	// 2026-12-01 (W8-B): REAL FNOL claim filing via the platform monolith
	// (ussdChannel.fileClaimFnol → the ONE real claims surface,
	// insuranceWorkflows.fileClaim). Session-keyed idempotency server-side:
	// a telco retry of the same session returns the SAME claim, never a
	// duplicate. Steps: type → policy number → description → amount.
	case text == "2*1" || text == "2*2" || text == "2*3" || text == "2*4" || text == "2*5":
		return "CON " + ussdClaimTypeLabel(lastField(text)) + " Claim\nEnter your policy number:"
	case len(text) > 4 && text[:2] == "2*" && countFields(text) == 3:
		return "CON " + ussdClaimTypeLabel(splitFields(text)[1]) + " Claim\nEnter brief incident description:"
	case len(text) > 4 && text[:2] == "2*" && countFields(text) == 4:
		return "CON Enter claimed amount (NGN):"
	case len(text) > 4 && text[:2] == "2*" && countFields(text) == 5:
		parts := splitFields(text)
		return ussdFileClaim(sessionID, phoneNumber, parts[2], ussdClaimTypeLabel(parts[1]), parts[3], parts[4])

	// Quote flow
	case text == "4*1":
		return `CON Motor Insurance Quote
Vehicle value (₦):
1. Under 2,000,000
2. 2,000,000 - 5,000,000
3. 5,000,000 - 10,000,000
4. Over 10,000,000`
	case text == "4*1*1":
		return "END Motor Insurance Quote:\nComprehensive: ₦15,000/year\nThird Party: ₦5,000/year\n\nDial *123*456*3# to pay now\nor visit insureportal.ng"

	default:
		return "END Invalid option. Please try again.\nDial " + serviceCode + " to start over."
	}
}

// ─── Platform monolith tRPC client + real USSD flows (2026-12-01, W8-B) ─────
// Same superjson wire format as @insureportal/channel-core (whatsapp-bot):
// queries via GET /api/trpc/<proc>?input=<urlencoded {"json":...}>, mutations
// via POST with a {"json":...} body; responses unwrap result.data.json.
// Channel auth: Authorization: Bearer <MONOLITH_SERVICE_TOKEN> — the server's
// ussdChannel router rejects any caller without serviceAuth. Every failure
// propagates honestly (fail-loud END text); nothing is ever invented.

type platformError struct{ msg string }

func (e *platformError) Error() string { return e.msg }

func platformConfigured() bool {
	return os.Getenv("PLATFORM_API_URL") != "" && os.Getenv("MONOLITH_SERVICE_TOKEN") != ""
}

// platformTrpc calls a ussdChannel procedure and returns the unwrapped
// payload. isMutation=false → GET (query); true → POST (mutation).
func platformTrpc(proc string, input map[string]any, isMutation bool) (map[string]any, error) {
	base := strings.TrimRight(os.Getenv("PLATFORM_API_URL"), "/")
	token := os.Getenv("MONOLITH_SERVICE_TOKEN")
	if base == "" || token == "" {
		return nil, &platformError{"USSD services not configured (PLATFORM_API_URL/MONOLITH_SERVICE_TOKEN unset)"}
	}
	payload, err := json.Marshal(map[string]any{"json": input})
	if err != nil {
		return nil, err
	}
	var req *http.Request
	if isMutation {
		req, err = http.NewRequest(http.MethodPost, base+"/api/trpc/"+proc, bytes.NewReader(payload))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
	} else {
		req, err = http.NewRequest(http.MethodGet, base+"/api/trpc/"+proc+"?input="+url.QueryEscape(string(payload)), nil)
		if err != nil {
			return nil, err
		}
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("x-channel-service", "ussd-gateway")
	client := &http.Client{Timeout: 12 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, &platformError{"platform unreachable"}
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, &platformError{"platform response unreadable"}
	}
	var envelope struct {
		Result *struct {
			Data struct {
				JSON map[string]any `json:"json"`
			} `json:"data"`
		} `json:"result"`
		Error *struct {
			JSON struct {
				Message string `json:"message"`
			} `json:"json"`
		} `json:"error"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return nil, &platformError{"platform returned unreadable response"}
	}
	if envelope.Error != nil {
		msg := envelope.Error.JSON.Message
		if msg == "" {
			msg = "platform error"
		}
		return nil, &platformError{msg}
	}
	if envelope.Result == nil {
		return nil, &platformError{"platform returned empty result"}
	}
	return envelope.Result.Data.JSON, nil
}

func ussdFail(service string, err error) string {
	log.Printf("[ussd] %s failed: %v", service, err)
	return "END " + service + " is temporarily unavailable via USSD.\nNo action was performed.\nPlease use the InsurePortal app or call 0800-INSURE."
}

func ussdClaimTypeLabel(key string) string {
	switch key {
	case "1":
		return "Motor Accident"
	case "2":
		return "Health/Medical"
	case "3":
		return "Property Damage"
	case "4":
		return "Travel"
	case "5":
		return "Life Insurance"
	default:
		return "Other"
	}
}

func ussdPolicyStatus(phoneNumber, policyNumber string) string {
	res, err := platformTrpc("ussdChannel.policyStatus", map[string]any{
		"phoneNumber": phoneNumber, "policyNumber": policyNumber,
	}, false)
	if err != nil {
		return ussdFail("Policy lookup", err)
	}
	return fmt.Sprintf("END Policy %s\nStatus: %v\nValid: %v to %v\nSum Insured: %v\nAnnual Premium: %v",
		res["policyNumber"], res["status"], res["startDate"], res["endDate"], res["sumInsured"], res["annualPremium"])
}

func ussdKycStatus(phoneNumber string) string {
	res, err := platformTrpc("ussdChannel.kycStatus", map[string]any{"phoneNumber": phoneNumber}, false)
	if err != nil {
		return ussdFail("KYC status", err)
	}
	return "END " + fmt.Sprint(res["message"])
}

func ussdPayPremium(sessionID, phoneNumber, policyNumber string) string {
	res, err := platformTrpc("ussdChannel.payPremium", map[string]any{
		"phoneNumber": phoneNumber, "policyNumber": policyNumber,
		// Session-derived idempotency key: telco retries of this session reuse
		// the same payment reference; no duplicate initiation.
		"idempotencyKey": "ussd-" + sessionID,
	}, true)
	if err != nil {
		return ussdFail("Premium payment", err)
	}
	msg := fmt.Sprintf("END Premium payment initiated.\nAmount: %v %v\nRef: %v\nComplete checkout in the InsurePortal app (link on your dashboard).",
		res["amount"], res["currency"], res["reference"])
	return msg
}

// 2026-12-03 (W37): day-cover activation via the platform monolith. Premium
// is computed server-side by the rating engine (usageCoverPricing) — the
// gateway only displays what the platform returns. days is validated
// (integer 1-30) before the call so malformed input fails fast at CON level.
func ussdActivateUsageCover(sessionID, phoneNumber, policyNumber, daysRaw string) string {
	days, err := strconv.Atoi(daysRaw)
	if err != nil || days < 1 || days > 30 {
		return "END Days must be a number between 1 and 30. Dial again to retry."
	}
	res, err := platformTrpc("ussdChannel.activateUsageCover", map[string]any{
		"phoneNumber": phoneNumber, "policyNumber": policyNumber,
		"days": days, "idempotencyKey": "ussd-" + sessionID,
	}, true)
	if err != nil {
		return ussdFail("Pay-per-trip cover", err)
	}
	msg := fmt.Sprintf("END Cover activated.\nPolicy: %s\nPremium: NGN %v\nStatus: %v\nRef: %v",
		policyNumber, res["premiumNGN"], res["status"], res["activationId"])
	return msg
}

func ussdFileClaim(sessionID, phoneNumber, policyNumber, claimType, description, amountStr string) string {
	amount, err := strconv.ParseFloat(amountStr, 64)
	if err != nil || amount <= 0 {
		return "END Invalid amount. Claim NOT filed.\nDial the code again to restart."
	}
	res, err := platformTrpc("ussdChannel.fileClaimFnol", map[string]any{
		"phoneNumber": phoneNumber, "policyNumber": policyNumber,
		"claimType": claimType, "claimedAmount": amount,
		"incidentDescription": description, "sessionId": sessionID,
	}, true)
	if err != nil {
		return ussdFail("Claim filing", err)
	}
	if res["claimNumber"] == nil {
		return "END Claim filing could not be confirmed.\nNo claim reference was issued.\nPlease file via the InsurePortal app or call 0800-INSURE."
	}
	return fmt.Sprintf("END Claim %v filed successfully (%s).\nOur claims team will contact you.\nTrack it in the InsurePortal app.",
		res["claimNumber"], claimType)
}

// walletTx executes a real wallet operation against the platform wallet API.
// FAIL-LOUD: without WALLET_API_URL, or when the API errors, the user gets an
// honest failure message — no balance, confirmation or reference is invented.
func walletTx(phoneNumber, op, amountStr, recipient string) string {
	opLabel := map[string]string{"cash_in": "cash-in", "cash_out": "cash-out", "balance": "balance enquiry", "transfer": "transfer"}[op]
	if opLabel == "" {
		opLabel = op
	}
	base := strings.TrimRight(os.Getenv("WALLET_API_URL"), "/")
	if base == "" {
		return "END Wallet service is temporarily unavailable via USSD.\nNo " + opLabel + " was performed.\nPlease use the InsurePortal app or call 0800-INSURE."
	}
	payload := map[string]string{"phoneNumber": phoneNumber, "operation": op}
	if amountStr != "" {
		amount, err := strconv.ParseFloat(amountStr, 64)
		if err != nil || amount <= 0 {
			return "END Invalid amount. Transaction cancelled."
		}
		payload["amount"] = strconv.FormatFloat(amount, 'f', 2, 64)
	}
	if recipient != "" {
		payload["recipient"] = recipient
	}
	body, _ := json.Marshal(payload)
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Post(base+"/api/v1/wallet/ussd", "application/json", strings.NewReader(string(body)))
	if err != nil {
		return "END Wallet service unreachable. No " + opLabel + " was performed.\nPlease try again later or call 0800-INSURE."
	}
	defer resp.Body.Close()
	var result struct {
		Balance   string `json:"balance"`
		Reference string `json:"reference"`
		Message   string `json:"message"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil || resp.StatusCode/100 != 2 {
		return "END " + opLabel + " failed (wallet API error " + strconv.Itoa(resp.StatusCode) + ").\nNo transaction was performed."
	}
	switch op {
	case "balance":
		return "END Wallet Balance: NGN " + result.Balance
	case "transfer":
		return "END Transfer of NGN " + payload["amount"] + " to " + recipient + " successful.\nRef: " + result.Reference
	default:
		return "END " + op + " of NGN " + payload["amount"] + " successful.\nRef: " + result.Reference
	}
}

func splitFields(text string) []string { return strings.Split(text, "*") }
func countFields(text string) int      { return len(splitFields(text)) }
func lastField(text string) string {
	f := splitFields(text)
	return f[len(f)-1]
}

func listActiveSessions(c *gin.Context) {
	_, active, _, _ := registry.snapshot()
	c.JSON(200, gin.H{
		"activeSessions": active,
		"note":           "session identifiers withheld; counts measured in-memory since process start",
	})
}

func getUSSDStats(c *gin.Context) {
	total, active, completed, topFlows := registry.snapshot()
	if topFlows == nil {
		topFlows = []string{}
	}
	c.JSON(200, gin.H{
		"totalSessions":     total,
		"activeSessions":    active,
		"completedSessions": completed,
		"topFlows":          topFlows,
		"window":            "in-memory since process start",
		"processStartedAt":  registry.startedAt.Format(time.RFC3339),
	})
}
