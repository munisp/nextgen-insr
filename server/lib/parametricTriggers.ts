/**
 * parametricTriggers.ts — 2026-12-04 (W35, Trust Dividend Rung 3 / risk
 * table): parametric settlement triggers. Flat-benefit flood cover with
 * parametric triggers in mapped clusters — when the weather feed says the
 * cluster flooded, claims are CREATED automatically (no loss adjuster).
 *
 * Feed: Open-Meteo (https://api.open-meteo.com/v1/forecast) — free, no API
 * key, real observations (daily precipitation_sum). Clusters are product-
 * as-data via PARAMETRIC_CLUSTERS_JSON:
 *   [{"code":"lagos_makoko","lat":6.49,"lon":3.39,"productCode":"STALL_STOCK",
 *     "rainMmThreshold":50.0}]
 * Missing/invalid cluster config = no-op with a loud log (never fabricated
 * triggers). Feed fetch failure = no-op this sweep (fail-quiet by design:
 * a missed sweep delays a payout, it never invents one).
 *
 * Idempotency: (trigger_code, feed_ref) unique — feed_ref is the
 * observation date, so a replayed sweep never double-creates claims.
 */
import { sql } from "drizzle-orm";

import { logger } from "../_core/logger";
import type { getDb } from "../db";

type ParamDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface ParametricCluster {
  code: string;
  lat: number;
  lon: number;
  productCode: string;
  rainMmThreshold: number;
}

export function loadParametricClusters(raw: string | undefined): ParametricCluster[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as ParametricCluster[];
    return parsed.filter(
      (c) =>
        typeof c?.code === "string" &&
        Number.isFinite(c?.lat) &&
        Number.isFinite(c?.lon) &&
        typeof c?.productCode === "string" &&
        Number.isFinite(c?.rainMmThreshold) && c.rainMmThreshold > 0,
    );
  } catch {
    logger.error("[Parametric] PARAMETRIC_CLUSTERS_JSON malformed — no triggers armed");
    return [];
  }
}

interface OpenMeteoDaily {
  daily?: { time?: string[]; precipitation_sum?: (number | null)[] };
}

/** Fetch yesterday's observed precipitation for a cluster. Real HTTP. */
export async function fetchObservedRainMm(cluster: ParametricCluster): Promise<{ date: string; mm: number } | null> {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${cluster.lat}&longitude=${cluster.lon}` +
    `&daily=precipitation_sum&past_days=1&forecast_days=1&timezone=Africa%2FLagos`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const body = (await res.json()) as OpenMeteoDaily;
    const times = body.daily?.time ?? [];
    const sums = body.daily?.precipitation_sum ?? [];
    // Index 0 = yesterday (past_days=1), the settled observation.
    const mm = sums[0];
    if (times.length === 0 || mm === null || mm === undefined) return null;
    return { date: times[0], mm: Number(mm) };
  } catch {
    return null;
  }
}

export interface ParametricSweepResult {
  clustersChecked: number;
  triggersFired: number;
  feedFailures: number;
}

/**
 * Sweep all armed clusters; fire a trigger event per breached threshold.
 * Claim creation itself is left to the claims-intake consumer of the
 * `parametric.trigger_fired` outbox event (the trigger engine never writes
 * claims directly — separation of signal from settlement).
 */
export async function sweepParametricTriggers(
  db: ParamDb,
  now: Date = new Date(),
): Promise<ParametricSweepResult> {
  const clusters = loadParametricClusters(process.env.PARAMETRIC_CLUSTERS_JSON);
  const result: ParametricSweepResult = { clustersChecked: 0, triggersFired: 0, feedFailures: 0 };

  for (const cluster of clusters) {
    result.clustersChecked++;
    const obs = await fetchObservedRainMm(cluster);
    if (!obs) {
      result.feedFailures++;
      continue;
    }
    if (obs.mm < cluster.rainMmThreshold) continue;

    const feedRef = `${obs.date}`;
    const ins = await db.execute(sql`
      INSERT INTO parametric_trigger_events
        (trigger_code, feed_ref, observed_value, threshold_value, cluster_code, payload)
      VALUES
        (${`rain_${cluster.code}`}, ${feedRef}, ${obs.mm}, ${cluster.rainMmThreshold},
         ${cluster.code}, ${JSON.stringify({ productCode: cluster.productCode, observedAt: obs.date })})
      ON CONFLICT (trigger_code, feed_ref) DO NOTHING
      RETURNING id
    `);
    if ((ins.rows?.length ?? 0) === 0) continue; // replayed observation
    const eventId = Number((ins.rows[0] as Record<string, unknown>).id);
    await db.execute(sql`
      INSERT INTO outbox_messages (aggregate_type, aggregate_id, topic, event_type, payload, status, created_at)
      VALUES ('parametric_trigger', ${String(eventId)}, 'parametric.trigger_fired', 'parametric.trigger_fired',
              ${JSON.stringify({ eventId, cluster: cluster.code, productCode: cluster.productCode, observedMm: obs.mm, thresholdMm: cluster.rainMmThreshold, date: obs.date })},
              'pending', ${now})
    `);
    result.triggersFired++;
    logger.warn({ cluster: cluster.code, mm: obs.mm }, "[Parametric] trigger fired");
  }
  return result;
}
