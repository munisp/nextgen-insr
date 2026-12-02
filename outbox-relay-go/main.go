package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"
	_ "github.com/lib/pq"
	"go.uber.org/zap"
)

type config struct {
	postgresURL    string
	pollInterval   time.Duration
	batchSize      int
	kafkaRestURL   string
	kafkaProxyURL  string
	platformAPIKey string
	maxAttempts    int
}

func loadConfig() *config {
	return &config{
		postgresURL:    getEnv("POSTGRES_URL", "postgres://insureportal:insureportal_dev@localhost:5432/insureportal?sslmode=disable"),
		pollInterval:   getEnvDuration("POLL_INTERVAL", 5*time.Second),
		batchSize:      getEnvInt("BATCH_SIZE", 50),
		kafkaRestURL:   getEnv("KAFKA_REST_URL", ""),
		kafkaProxyURL:  getEnv("PLATFORM_BASE_URL", ""),
		platformAPIKey: getEnv("PLATFORM_API_KEY", ""),
		maxAttempts:    getEnvInt("MAX_ATTEMPTS", 5),
	}
}
func getEnv(key, def string) string { if v, ok := os.LookupEnv(key); ok { return v }; return def }
func getEnvInt(key string, def int) int { if v, ok := os.LookupEnv(key); ok { if n, err := strconv.Atoi(v); err == nil { return n } }; return def }
func getEnvDuration(key string, def time.Duration) time.Duration { if v, ok := os.LookupEnv(key); ok { if d, err := time.ParseDuration(v); err == nil { return d } }; return def }

type outboxRow struct {
	ID string; AggregateID string; AggregateType string; EventType string; Topic string
	Payload []byte; Headers []byte; Status string; Attempts int; MaxAttempts int
}

type kafkaEnvelope struct {
	ProducingService string                 `json:"producing_service"`
	SchemaVersion    string                 `json:"schema_version"`
	CorrelationID    string                 `json:"correlation_id"`
	EventType        string                 `json:"event_type"`
	AggregateID      string                 `json:"aggregate_id"`
	AggregateType    string                 `json:"aggregate_type"`
	Topic            string                 `json:"topic"`
	Payload          map[string]interface{} `json:"payload"`
	Timestamp        string                 `json:"timestamp"`
}

func main() {
	logger, err := zap.NewProduction()
	if err != nil { panic(fmt.Sprintf("init logger: %v", err)) }
	defer func() { _ = logger.Sync() }()
	zap.ReplaceGlobals(logger)
	log := zap.L()
	cfg := loadConfig()
	mode := "none"
	if cfg.kafkaRestURL != "" {
		mode = "kafka-rest"
	} else if cfg.kafkaProxyURL != "" {
		mode = "platform-proxy"
	}
	log.Info("Outbox relay starting", zap.String("postgres", cfg.postgresURL), zap.Duration("interval", cfg.pollInterval), zap.Int("batch", cfg.batchSize), zap.String("publishMode", mode))
	db, err := sql.Open("postgres", cfg.postgresURL)
	if err != nil { log.Fatal("postgres open", zap.Error(err)) }
	defer db.Close()
	if err := db.Ping(); err != nil { log.Fatal("postgres ping", zap.Error(err)) }
	log.Info("Postgres connected")
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ticker := time.NewTicker(cfg.pollInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done(): log.Info("Outbox relay shutting down"); return
		case <-ticker.C:
			if err := pollAndPublish(ctx, db, cfg, log); err != nil { log.Error("poll cycle failed", zap.Error(err)) }
		}
	}
}

func pollAndPublish(ctx context.Context, db *sql.DB, cfg *config, log *zap.Logger) error {
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelReadCommitted})
	if err != nil { return fmt.Errorf("begin tx: %w", err) }
	defer func() { _ = tx.Rollback() }()
	rows, err := tx.QueryContext(ctx, `SELECT id, aggregate_id, aggregate_type, event_type, topic, payload, headers, status, attempts, max_attempts FROM outbox_messages WHERE status IN ('pending', 'failed') AND (next_retry_at IS NULL OR next_retry_at <= NOW()) AND attempts < max_attempts AND (expires_at IS NULL OR expires_at > NOW()) ORDER BY created_at ASC FOR UPDATE SKIP LOCKED LIMIT $1`, cfg.batchSize)
	if err != nil { return fmt.Errorf("select: %w", err) }
	defer rows.Close()
	var msgs []outboxRow
	for rows.Next() {
		var m outboxRow
		if err := rows.Scan(&m.ID, &m.AggregateID, &m.AggregateType, &m.EventType, &m.Topic, &m.Payload, &m.Headers, &m.Status, &m.Attempts, &m.MaxAttempts); err != nil { log.Error("scan row", zap.Error(err)); continue }
		msgs = append(msgs, m)
	}
	_ = rows.Close()
	if len(msgs) == 0 { return nil }
	published := 0; failed := 0
	for _, m := range msgs {
		if err := publishToKafka(ctx, cfg, m, log); err != nil {
			log.Warn("publish failed", zap.String("id", m.ID), zap.Error(err)); failed++
			nextRetry := time.Now().Add(time.Duration(m.Attempts+1) * time.Second * time.Duration(m.Attempts+1))
			_, _ = tx.ExecContext(ctx, `UPDATE outbox_messages SET status = CASE WHEN attempts + 1 >= max_attempts THEN 'dead_letter' ELSE 'failed' END, attempts = attempts + 1, next_retry_at = $1, last_error = $2, updated_at = NOW() WHERE id = $3`, nextRetry, err.Error(), m.ID)
			continue
		}
		published++
		_, _ = tx.ExecContext(ctx, `UPDATE outbox_messages SET status = 'sent', processed_at = NOW(), updated_at = NOW(), last_error = NULL WHERE id = $1`, m.ID)
	}
	if err := tx.Commit(); err != nil { return fmt.Errorf("commit: %w", err) }
	if published > 0 || failed > 0 { log.Info("outbox cycle", zap.Int("published", published), zap.Int("failed", failed)) }
	return nil
}

func publishToKafka(ctx context.Context, cfg *config, m outboxRow, log *zap.Logger) error {
	var headers map[string]interface{}
	if len(m.Headers) > 0 { _ = json.Unmarshal(m.Headers, &headers) }
	var payload map[string]interface{}
	if len(m.Payload) > 0 { _ = json.Unmarshal(m.Payload, &payload) }
	env := kafkaEnvelope{
		ProducingService: stringOr(headers["producing_service"], "insureportal-trpc"),
		SchemaVersion:    stringOr(headers["schema_version"], "1"),
		CorrelationID:    stringOr(headers["correlation_id"], m.ID),
		EventType:        m.EventType, AggregateID: m.AggregateID, AggregateType: m.AggregateType,
		Topic: m.Topic, Payload: payload, Timestamp: time.Now().UTC().Format(time.RFC3339),
	}

	if cfg.kafkaRestURL != "" {
		// (W13 2026-12-02) Direct Kafka REST Proxy mode.
		// KAFKA_REST_URL must point at the kafka-rest service from docker-compose.yaml
		// (the file that owns Kafka infra). The merge-delta docker-compose.yml does
		// not yet define kafka-rest or outbox-relay-go services.
		restBody := map[string]interface{}{
			"records": []map[string]interface{}{
				{"key": m.AggregateID, "value": env},
			},
		}
		body, err := json.Marshal(restBody)
		if err != nil { return fmt.Errorf("marshal rest body: %w", err) }
		url := cfg.kafkaRestURL + "/topics/" + m.Topic
		req, err := http.NewRequestWithContext(ctx, "POST", url, bytes.NewReader(body))
		if err != nil { return fmt.Errorf("new request: %w", err) }
		req.Header.Set("Content-Type", "application/vnd.kafka.json.v2+json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil { return fmt.Errorf("kafka rest publish: %w", err) }
		defer resp.Body.Close()
		if resp.StatusCode >= 300 { return fmt.Errorf("kafka rest publish status %d", resp.StatusCode) }
		return nil
	}

	if cfg.kafkaProxyURL != "" {
		body, err := json.Marshal(env)
		if err != nil { return fmt.Errorf("marshal: %w", err) }
		url := cfg.kafkaProxyURL + "/v1/events/publish"
		req, err := http.NewRequestWithContext(ctx, "POST", url, bytes.NewReader(body))
		if err != nil { return fmt.Errorf("new request: %w", err) }
		req.Header.Set("Content-Type", "application/json")
		if cfg.platformAPIKey != "" { req.Header.Set("Authorization", "Bearer "+cfg.platformAPIKey) }
		resp, err := http.DefaultClient.Do(req)
		if err != nil { return fmt.Errorf("proxy publish: %w", err) }
		defer resp.Body.Close()
		if resp.StatusCode >= 300 { return fmt.Errorf("proxy publish status %d", resp.StatusCode) }
		return nil
	}
	log.Warn("No Kafka proxy configured", zap.String("id", m.ID), zap.String("topic", m.Topic))
	return fmt.Errorf("no kafka proxy configured")
}

func stringOr(v interface{}, def string) string { if s, ok := v.(string); ok && s != "" { return s }; return def }
