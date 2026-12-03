// Package main implements the Event Bridge — Kafka consumer → bronze landing on object storage.
// 2026-12-02 W17-A: Writes raw JSON envelopes to MinIO bronze-landing prefix.
// 2026-12-03 W29: Config wrapped behind operator-style interface (OPENDAL_* env vars
// with fallback to legacy MINIO_*). MinIO client KEPT — see MATURITY_NOTE below.
// Exactly-once-ish via offset+partition+topic dedupe manifest in Postgres.
// Graceful Kafka-down retry with exponential backoff.
// Prometheus-style /healthz endpoint.

package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/confluentinc/confluent-kafka-go/v2/kafka"
	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
	_ "github.com/lib/pq"
)

// MATURITY_NOTE (W29):
// The Apache OpenDAL Go binding (github.com/apache/opendal/bindings/go) is
// available but at v0.1.16 (May 2026). Each backend requires a separate
// companion module (opendal-go-services/<scheme>) with strict ABI compatibility
// between the binding and the C library. For a critical Kafka consumer that
// must not drop messages, the risk of ABI mismatch or runtime instability
// outweighs the abstraction benefit. The MinIO client is mature, well-tested,
// and already in use. We therefore KEEP minio-go but wrap config behind the
// same operator-style interface so the deployment manifest is uniform.
// When opendal-go reaches >=v1.0 with stable S3/MinIO companion modules,
// migrate by replacing NewBronzeLanding with opendal.NewOperator("s3", ...).

type DedupeKey struct {
	Topic     string `json:"topic"`
	Partition int32  `json:"partition"`
	Offset    int64  `json:"offset"`
}

func (k DedupeKey) String() string {
	return fmt.Sprintf("%s:%d:%d", k.Topic, k.Partition, k.Offset)
}

func (k DedupeKey) Hash() string {
	h := sha256.New()
	_, _ = h.Write([]byte(k.String()))
	return hex.EncodeToString(h.Sum(nil))
}

// Config unified behind operator-style env vars (W29).
// Reads OPENDAL_* first, falls back to legacy MINIO_* / KAFKA_*.
type Config struct {
	KafkaBrokers   string
	KafkaGroupID   string
	KafkaTopics    []string
	StorageEndpoint  string
	StorageAccessKey string
	StorageSecretKey string
	StorageBucket    string
	StoragePrefix    string
	PostgresDSN    string
	Port           string
	MaxRetries     int
	InitialBackoff time.Duration
}

func loadConfig() Config {
	return Config{
		KafkaBrokers:   getEnv("KAFKA_BROKERS", "kafka:9092"),
		KafkaGroupID:   getEnv("KAFKA_GROUP_ID", "event-bridge-bronze"),
		KafkaTopics:    strings.Split(getEnv("KAFKA_TOPICS", "policy.created,claim.notified,payment.processed"), ","),
		// W29: unified operator-style config — OPENDAL_* takes precedence, legacy MINIO_* fallback
		StorageEndpoint:  getEnv("OPENDAL_S3_ENDPOINT", getEnv("MINIO_ENDPOINT", "http://minio:9000")),
		StorageAccessKey: getEnv("OPENDAL_S3_ACCESS_KEY_ID", getEnv("MINIO_ACCESS_KEY", "minioadmin")),
		StorageSecretKey: getEnv("OPENDAL_S3_SECRET_ACCESS_KEY", getEnv("MINIO_SECRET_KEY", "minioadmin")),
		StorageBucket:    getEnv("OPENDAL_S3_BUCKET", getEnv("MINIO_BUCKET", "bronze-landing")),
		StoragePrefix:    getEnv("OPENDAL_STORAGE_PREFIX", getEnv("MINIO_PREFIX", "events")),
		PostgresDSN:      getEnv("POSTGRES_DSN", "postgresql://postgres:postgres@localhost:5432/insuretech"),
		Port:             getEnv("PORT", "8080"),
		MaxRetries:       5,
		InitialBackoff:   1 * time.Second,
	}
}

func getEnv(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

type DedupeStore struct {
	db *sql.DB
}

func NewDedupeStore(dsn string) (*DedupeStore, error) {
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		return nil, err
	}
	if err := db.Ping(); err != nil {
		return nil, fmt.Errorf("postgres ping failed: %w", err)
	}
	_, err = db.Exec(`CREATE TABLE IF NOT EXISTS event_bridge_manifest (
		id SERIAL PRIMARY KEY, topic VARCHAR(256) NOT NULL, partition INT NOT NULL,
		offset BIGINT NOT NULL, key_hash VARCHAR(64) NOT NULL UNIQUE,
		landed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), object_key VARCHAR(512) NOT NULL
	)`)
	if err != nil {
		return nil, err
	}
	return &DedupeStore{db: db}, nil
}

func (s *DedupeStore) IsDelivered(key DedupeKey) (bool, error) {
	var exists bool
	row := s.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM event_bridge_manifest WHERE key_hash = $1)`, key.Hash())
	err := row.Scan(&exists)
	return exists, err
}

func (s *DedupeStore) MarkDelivered(key DedupeKey, objectKey string) error {
	_, err := s.db.Exec(`
		INSERT INTO event_bridge_manifest (topic, partition, offset, key_hash, object_key)
		VALUES ($1, $2, $3, $4, $5) ON CONFLICT (key_hash) DO NOTHING
	`, key.Topic, key.Partition, key.Offset, key.Hash(), objectKey)
	return err
}

type BronzLanding struct {
	minio      *minio.Client
	bucket     string
	prefix     string
	dedupe     *DedupeStore
	maxRetries int
	backoff    time.Duration
}

func NewBronzeLanding(cfg Config, dedupe *DedupeStore) (*BronzLanding, error) {
	minioClient, err := minio.New(strings.TrimPrefix(cfg.StorageEndpoint, "http://"), &minio.Options{
		Creds:  credentials.NewStaticV4(cfg.StorageAccessKey, cfg.StorageSecretKey, ""),
		Secure: false,
	})
	if err != nil {
		return nil, fmt.Errorf("minio client init failed: %w", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	exists, err := minioClient.BucketExists(ctx, cfg.StorageBucket)
	if err != nil {
		return nil, fmt.Errorf("minio bucket check failed: %w", err)
	}
	if !exists {
		if err := minioClient.MakeBucket(ctx, cfg.StorageBucket, minio.MakeBucketOptions{}); err != nil {
			return nil, fmt.Errorf("minio bucket create failed: %w", err)
		}
	}
	return &BronzLanding{
		minio: minioClient, bucket: cfg.StorageBucket, prefix: cfg.StoragePrefix,
		dedupe: dedupe, maxRetries: cfg.MaxRetries, backoff: cfg.InitialBackoff,
	}, nil
}

func (bl *BronzLanding) WriteMessage(key DedupeKey, payload []byte) error {
	objectKey := fmt.Sprintf("%s/topic=%s/partition=%d/%s-%d.json",
		bl.prefix, key.Topic, key.Partition, time.Now().UTC().Format("20060102T150405"), key.Offset)
	for attempt := 0; attempt < bl.maxRetries; attempt++ {
		if attempt > 0 {
			sleep := bl.backoff * time.Duration(1<<attempt)
			log.Printf("[EventBridge] retry %d for %s after %v", attempt, key, sleep)
			time.Sleep(sleep)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		_, err := bl.minio.PutObject(ctx, bl.bucket, objectKey, strings.NewReader(string(payload)), int64(len(payload)), minio.PutObjectOptions{ContentType: "application/json"})
		cancel()
		if err != nil {
			log.Printf("[EventBridge] minio write failed (attempt %d): %v", attempt+1, err)
			continue
		}
		if err := bl.dedupe.MarkDelivered(key, objectKey); err != nil {
			log.Printf("[EventBridge] dedupe mark failed (attempt %d): %v", attempt+1, err)
			continue
		}
		log.Printf("[EventBridge] landed %s → %s", key, objectKey)
		return nil
	}
	return fmt.Errorf("failed to write %s after %d attempts", key, bl.maxRetries)
}

type Health struct {
	Status    string    `json:"status"`
	Service   string    `json:"service"`
	CheckedAt time.Time `json:"checked_at"`
}

func main() {
	cfg := loadConfig()
	log.Printf("[EventBridge] Starting on port %s, topics=%v", cfg.Port, cfg.KafkaTopics)
	dedupe, err := NewDedupeStore(cfg.PostgresDSN)
	if err != nil {
		log.Fatalf("[EventBridge] Dedupe store unavailable: %v", err)
	}
	defer dedupe.db.Close()
	landing, err := NewBronzeLanding(cfg, dedupe)
	if err != nil {
		log.Fatalf("[EventBridge] Bronze landing unavailable: %v", err)
	}
	consumer, err := kafka.NewConsumer(&kafka.ConfigMap{
		"bootstrap.servers": cfg.KafkaBrokers,
		"group.id":          cfg.KafkaGroupID,
		"auto.offset.reset": "earliest",
		"enable.auto.commit": false,
	})
	if err != nil {
		log.Fatalf("[EventBridge] Kafka consumer init failed: %v", err)
	}
	defer consumer.Close()
	if err := consumer.SubscribeTopics(cfg.KafkaTopics, nil); err != nil {
		log.Fatalf("[EventBridge] Kafka subscribe failed: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		h := Health{Status: "healthy", Service: "event-bridge", CheckedAt: time.Now().UTC()}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(h)
	})
	server := &http.Server{Addr: ":" + cfg.Port, Handler: mux}
	go func() {
		if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Printf("[EventBridge] HTTP server error: %v", err)
		}
	}()
	go func() {
		kafkaRetry := 0
		for {
			select {
			case <-ctx.Done():
				return
			default:
			}
			msg, err := consumer.ReadMessage(1 * time.Second)
			if err != nil {
				if kafkaErr, ok := err.(kafka.Error); ok && kafkaErr.Code() == kafka.ErrTimedOut {
					kafkaRetry = 0
					continue
				}
				kafkaRetry++
				sleep := time.Duration(1<<min(kafkaRetry, 6)) * time.Second // exponential backoff, capped at 64s
				log.Printf("[EventBridge] Kafka read error: %v; retrying in %v", err, sleep)
				time.Sleep(sleep)
				continue
			}
			kafkaRetry = 0
			key := DedupeKey{
				Topic:     *msg.TopicPartition.Topic,
				Partition: msg.TopicPartition.Partition,
				Offset:    int64(msg.TopicPartition.Offset),
			}
			delivered, err := dedupe.IsDelivered(key)
			if err != nil {
				log.Printf("[EventBridge] Dedupe check error: %v", err)
				continue
			}
			if delivered {
				log.Printf("[EventBridge] skipping duplicate %s", key)
				_, _ = consumer.CommitMessage(msg)
				continue
			}
			if err := landing.WriteMessage(key, msg.Value); err != nil {
				log.Printf("[EventBridge] Write failed for %s: %v", key, err)
				continue
			}
			_, _ = consumer.CommitMessage(msg)
		}
	}()
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	<-sigCh
	log.Println("[EventBridge] shutting down...")
	cancel()
	sCtx, sCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer sCancel()
	_ = server.Shutdown(sCtx)
}
