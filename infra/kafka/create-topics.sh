#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Kafka Topic Provisioning Script — InsurePortal Agency Banking Platform
#
# Creates all required Kafka topics with appropriate partitions and replication.
# Run once after Kafka starts: ./infra/kafka/create-topics.sh
#
# Prerequisites:
#   - kafka-topics.sh available (Kafka bin directory in PATH)
#   - Kafka broker reachable at KAFKA_BROKERS
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

KAFKA_BROKERS="${KAFKA_BROKERS:-localhost:9092}"
REPLICATION_FACTOR="${KAFKA_REPLICATION_FACTOR:-1}"  # 3 in production cluster

echo "[Kafka] Connecting to brokers: ${KAFKA_BROKERS}"

# Helper function to create topic if it doesn't exist
create_topic() {
  local TOPIC=$1
  local PARTITIONS=$2
  local RETENTION_MS=$3
  local CLEANUP_POLICY="${4:-delete}"

  kafka-topics.sh \
    --bootstrap-server "${KAFKA_BROKERS}" \
    --create \
    --if-not-exists \
    --topic "${TOPIC}" \
    --partitions "${PARTITIONS}" \
    --replication-factor "${REPLICATION_FACTOR}" \
    --config retention.ms="${RETENTION_MS}" \
    --config cleanup.policy="${CLEANUP_POLICY}" \
    --config min.insync.replicas=1 \
    && echo "[Kafka] ✓ Topic: ${TOPIC} (${PARTITIONS} partitions, retention: ${RETENTION_MS}ms)"
}

# 2026-11-30 (W4-A item 5, infra-audit 96-partition tuning): create_topic
# --if-not-exists is a NO-OP on existing topics — it can never raise the
# partition count of an already-provisioned cluster, so the previous script
# silently left hot topics at 12 forever. ensure_topic creates when absent
# and ALTERs when the existing count is lower (Kafka only scales
# partitions UP — the audit target is therefore the floor, never reduced).
ensure_topic() {
  local TOPIC=$1
  local PARTITIONS=$2
  local RETENTION_MS=$3
  local CLEANUP_POLICY="${4:-delete}"
  local CURRENT
  CURRENT=$(kafka-topics.sh --bootstrap-server "${KAFKA_BROKERS}" --describe --topic "${TOPIC}" 2>/dev/null \
    | grep -c "Partition: " || true)
  if [ "${CURRENT}" = "0" ]; then
    create_topic "${TOPIC}" "${PARTITIONS}" "${RETENTION_MS}" "${CLEANUP_POLICY}"
  elif [ "${CURRENT}" -lt "${PARTITIONS}" ]; then
    kafka-topics.sh \
      --bootstrap-server "${KAFKA_BROKERS}" \
      --alter \
      --topic "${TOPIC}" \
      --partitions "${PARTITIONS}" \
      && echo "[Kafka] up-scaled: ${TOPIC} partitions ${CURRENT} -> ${PARTITIONS} (2026-11-30 audit target)"
  else
    echo "[Kafka] ok: ${TOPIC} already at ${CURRENT} partitions (>= target ${PARTITIONS})"
  fi
}

# Hot topics (2026-11-30, infra-audit): partition-parallelism-bound —
# transaction lifecycle + the fraud event firehose. Raised to the audited
# 96-partition target via ensure_topic (alters existing clusters in place).
# Cold topics (DLQs, settlement dailies, agent lifecycle, carrier status)
# stay at their current counts: partitions cannot be reduced and idle
# partitions cost broker memory/file-handles with zero consumer benefit.

# ── Core transaction topics ───────────────────────────────────────────────────
# 7 days retention for transaction events
ensure_topic "insureportal.transactions.created"     96  604800000
ensure_topic "insureportal.transactions.completed"     96  604800000
ensure_topic "insureportal.transactions.failed"     96  604800000
create_topic "insureportal.transactions.reversed"    6   604800000

# ── Float management topics ───────────────────────────────────────────────────
create_topic "insureportal.float.topup.requested"    6   604800000
create_topic "insureportal.float.topup.approved"     6   604800000
create_topic "insureportal.float.topup.rejected"     6   604800000
create_topic "insureportal.float.balance.updated"    6   86400000   # 1 day

# ── Fraud detection topics ────────────────────────────────────────────────────
ensure_topic "insureportal.fraud.events"     96  2592000000  # 30 days
create_topic "insureportal.fraud.alerts"             6   2592000000
create_topic "insureportal.fraud.decisions"          6   2592000000

# ── SIM orchestrator topics ───────────────────────────────────────────────────
create_topic "insureportal.sim.probe.readings"       6   86400000   # 1 day
create_topic "insureportal.sim.failover.events"      6   604800000
create_topic "insureportal.sim.carrier.status"       3   86400000

# ── Settlement topics ─────────────────────────────────────────────────────────
create_topic "insureportal.settlement.daily"         3   2592000000  # 30 days
create_topic "insureportal.settlement.completed"     3   2592000000
create_topic "insureportal.settlement.failed"        3   2592000000

# ── Agent lifecycle topics ────────────────────────────────────────────────────
create_topic "insureportal.agent.registered"         3   -1          # infinite
create_topic "insureportal.agent.suspended"          3   -1
create_topic "insureportal.agent.kyc.completed"      3   -1

# ── Audit log topics (compacted — infinite retention) ─────────────────────────
create_topic "insureportal.audit.log"                6   -1  compact

# ── Push notification topics ──────────────────────────────────────────────────
create_topic "insureportal.push.notifications"       6   3600000    # 1 hour

# ── Dead letter queues ────────────────────────────────────────────────────────
create_topic "insureportal.dlq.transactions"         3   604800000
create_topic "insureportal.dlq.settlements"          3   604800000
create_topic "insureportal.dlq.notifications"        3   604800000

echo ""
echo "[Kafka] ✅ All topics provisioned"
kafka-topics.sh --bootstrap-server "${KAFKA_BROKERS}" --list | grep "insureportal\." | wc -l | xargs -I{} echo "[Kafka] Total insureportal topics: {}"
