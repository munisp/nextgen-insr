// ledger-gateway — TigerBeetle ledger gateway (W4-B item 1, 2026-11-30).
//
// Sits between the Node platform (server/tbClient.ts) and the TigerBeetle
// cluster, replacing the per-transfer HTTP sidecar hop with a native
// tigerbeetle-go client that AUTOBATCHES concurrent transfers into single
// CreateTransfers calls (TB's sweet spot — the wire protocol batches up to
// 8189 events/message).
//
// Config (all env, fail-closed):
//
//	TB_ADDRESSES        comma list, default "127.0.0.1:3000" (single shard)
//	TB_CLUSTER_ID       uint64, default 0
//	SHARD_MAP_JSON      optional {"prefix":"addrs",...,"default":"addrs"} —
//	                    shard routing seam (docs/tb-sharding.md); unset =
//	                    single-shard current behavior
//	PORT                default 3101
//	GATEWAY_MAX_BATCH   default 1024 (TB ceiling 8189)
//	GATEWAY_LINGER_MS   default 2 (flush window)
//	GATEWAY_QUEUE_SIZE  default 65536
//
// Graceful drain: SIGTERM/SIGINT stops intake, flushes queued transfers,
// then exits (http.Server.Shutdown + Batcher.Close).
package main

import (
	"context"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	tb "github.com/tigerbeetle/tigerbeetle-go"

	"github.com/insureportal/ledger-gateway/internal/ledger"
)

func envOr(k, def string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return def
}

func envInt(k string, def int) int {
	if v := os.Getenv(k); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return def
}

func main() {
	logger := log.New(os.Stdout, "[ledger-gateway] ", log.LstdFlags|log.LUTC)

	clusterID, err := strconv.ParseUint(envOr("TB_CLUSTER_ID", "0"), 10, 64)
	if err != nil {
		logger.Fatalf("TB_CLUSTER_ID: %v", err)
	}

	shards, err := ledger.ParseShardMap(os.Getenv("SHARD_MAP_JSON"))
	if err != nil {
		logger.Fatalf("invalid shard map: %v", err)
	}

	// Build one TB client per shard. Single-shard default = TB_ADDRESSES.
	clients := make(map[string]*ledger.ShardClient)
	if shards == nil {
		addrs := strings.Split(envOr("TB_ADDRESSES", "127.0.0.1:3000"), ",")
		c, err := tb.NewClient(tb.ToUint128(clusterID), addrs)
		if err != nil {
			logger.Fatalf("tigerbeetle client (default shard %v): %v", addrs, err)
		}
		clients["default"] = &ledger.ShardClient{Key: "default", Client: c}
		logger.Printf("single-shard mode: default → %v", addrs)
	} else {
		for key := range shards {
			addrs, err := shards.Addresses(key)
			if err != nil {
				logger.Fatalf("shard %q: %v", key, err)
			}
			c, err := tb.NewClient(tb.ToUint128(clusterID), addrs)
			if err != nil {
				logger.Fatalf("tigerbeetle client (shard %q %v): %v", key, addrs, err)
			}
			clients[key] = &ledger.ShardClient{Key: key, Client: c}
			logger.Printf("shard %q → %v", key, addrs)
		}
	}

	metrics := ledger.NewMetrics()
	batcher := ledger.NewBatcher(
		clients, shards,
		envInt("GATEWAY_QUEUE_SIZE", 65536),
		envInt("GATEWAY_MAX_BATCH", 1024),
		time.Duration(envInt("GATEWAY_LINGER_MS", 2))*time.Millisecond,
		metrics,
	)

	srv := &ledger.Server{
		Batcher:  batcher,
		Clients:  clients,
		Shards:   shards,
		Registry: ledger.NewRefRegistry(24*time.Hour, 1_000_000),
		Metrics:  metrics,
	}

	httpSrv := &http.Server{
		Addr:              ":" + envOr("PORT", "3101"),
		Handler:           srv.Routes(),
		ReadHeaderTimeout: 5 * time.Second,
	}

	go func() {
		logger.Printf("listening on %s", httpSrv.Addr)
		if err := httpSrv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			logger.Fatalf("http: %v", err)
		}
	}()

	// Graceful drain: SIGTERM/SIGINT → stop intake, flush queued batches.
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGTERM, syscall.SIGINT)
	<-sig
	logger.Printf("shutdown: draining queued transfers")
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	batcher.Close() // flushes remaining queue before returning
	if err := httpSrv.Shutdown(ctx); err != nil {
		logger.Printf("http shutdown: %v", err)
	}
	for _, sc := range clients {
		sc.Client.Close()
	}
	logger.Printf("shutdown complete")
}
