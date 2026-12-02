package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"go.uber.org/zap"
)

func TestLoadConfigDefaults(t *testing.T) {
	cfg := loadConfig()
	if cfg.batchSize != 50 { t.Fatalf("expected batchSize 50, got %d", cfg.batchSize) }
	if cfg.pollInterval != 5*time.Second { t.Fatalf("expected pollInterval 5s, got %v", cfg.pollInterval) }
	if cfg.maxAttempts != 5 { t.Fatalf("expected maxAttempts 5, got %d", cfg.maxAttempts) }
	if cfg.kafkaRestURL != "" { t.Fatalf("expected kafkaRestURL empty by default, got %s", cfg.kafkaRestURL) }
}

func TestKafkaEnvelopeSerialization(t *testing.T) {
	env := kafkaEnvelope{
		ProducingService: "insureportal-trpc", SchemaVersion: "1", CorrelationID: "corr-123",
		EventType: "premium.autopay_executed", AggregateID: "42", AggregateType: "premium",
		Topic: "premium-events", Payload: map[string]interface{}{"premiumId": 42, "amountKobo": 50000},
		Timestamp: time.Now().UTC().Format(time.RFC3339),
	}
	b, err := json.Marshal(env)
	if err != nil { t.Fatalf("marshal: %v", err) }
	var out map[string]interface{}
	if err := json.Unmarshal(b, &out); err != nil { t.Fatalf("unmarshal: %v", err) }
	if out["producing_service"] != "insureportal-trpc" { t.Fatalf("producing_service mismatch") }
	if out["schema_version"] != "1" { t.Fatalf("schema_version mismatch") }
	if out["correlation_id"] != "corr-123" { t.Fatalf("correlation_id mismatch") }
	if out["event_type"] != "premium.autopay_executed" { t.Fatalf("event_type mismatch") }
}

func TestStringOr(t *testing.T) {
	if stringOr("hello", "def") != "hello" { t.Fatal("expected hello") }
	if stringOr(nil, "def") != "def" { t.Fatal("expected def") }
	if stringOr("", "def") != "def" { t.Fatal("expected def") }
}

// (W13 2026-12-02) REST-proxy mode tests.

func TestPublishToKafkaRestProxy(t *testing.T) {
	var capturedPath string
	var capturedContentType string
	var capturedBody []byte

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		capturedPath = r.URL.Path
		capturedContentType = r.Header.Get("Content-Type")
		body, _ := io.ReadAll(r.Body)
		capturedBody = body
		w.Header().Set("Content-Type", "application/vnd.kafka.v2+json")
		w.WriteHeader(http.StatusOK)
		w.Write([]byte(`{"offsets":[{"partition":0,"offset":1}]}`))
	}))
	defer ts.Close()

	cfg := &config{kafkaRestURL: ts.URL}
	m := outboxRow{
		ID: "msg-1", AggregateID: "agg-1", AggregateType: "test",
		EventType: "TestEvent", Topic: "test-topic",
		Payload:   []byte(`{"foo":"bar"}`),
		Headers:   []byte(`{"producing_service":"test-svc","correlation_id":"corr-1"}`),
	}

	log, _ := zap.NewDevelopment()
	err := publishToKafka(context.Background(), cfg, m, log)
	if err != nil {
		t.Fatalf("expected no error, got %v", err)
	}

	if capturedPath != "/topics/test-topic" {
		t.Fatalf("expected path /topics/test-topic, got %s", capturedPath)
	}
	if capturedContentType != "application/vnd.kafka.json.v2+json" {
		t.Fatalf("expected content-type application/vnd.kafka.json.v2+json, got %s", capturedContentType)
	}

	var restBody map[string]interface{}
	if err := json.Unmarshal(capturedBody, &restBody); err != nil {
		t.Fatalf("unmarshal body: %v", err)
	}
	records, ok := restBody["records"].([]interface{})
	if !ok || len(records) != 1 {
		t.Fatalf("expected 1 record, got %v", restBody["records"])
	}
	rec := records[0].(map[string]interface{})
	if rec["key"] != "agg-1" {
		t.Fatalf("expected key agg-1, got %v", rec["key"])
	}
	value, ok := rec["value"].(map[string]interface{})
	if !ok {
		t.Fatalf("expected value to be object, got %T", rec["value"])
	}
	if value["event_type"] != "TestEvent" {
		t.Fatalf("expected event_type TestEvent, got %v", value["event_type"])
	}
	if value["aggregate_id"] != "agg-1" {
		t.Fatalf("expected aggregate_id agg-1, got %v", value["aggregate_id"])
	}
	if value["topic"] != "test-topic" {
		t.Fatalf("expected topic test-topic, got %v", value["topic"])
	}
}

func TestPublishToKafkaRestProxyErrorStatus(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		w.Write([]byte(`{"error_code":50002,"message":"Kafka error"}`))
	}))
	defer ts.Close()

	cfg := &config{kafkaRestURL: ts.URL}
	m := outboxRow{ID: "msg-1", AggregateID: "agg-1", AggregateType: "test", EventType: "TestEvent", Topic: "test-topic"}
	log, _ := zap.NewDevelopment()
	err := publishToKafka(context.Background(), cfg, m, log)
	if err == nil {
		t.Fatal("expected error for >=300 status")
	}
	if !strings.Contains(err.Error(), "503") {
		t.Fatalf("expected status 503 in error, got %v", err)
	}
}
