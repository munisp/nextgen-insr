/**
 * communityGiveback.ts — 2026-12-05 (W45b): community giveback pool summary.
 *
 * Lemonade-style giveback economics computed from REAL platform books —
 * never caller-supplied figures: premiums collected (premiums.status =
 * 'paid'), claims paid (claims_payments.status = 'processed'), outstanding
 * reserves (claim_reserves latest movement net amount), minus an expense
 * allowance from systemConfig ('giveback.expenseRatioBps', default 2500 =
 * 25%; malformed value fails LOUD like the W43 green-lane config).
 *
 * Authz: adminProcedure (giveback allocation is a board/actuarial view).
 * Read-only: writes nothing except an audit row. Fail-closed: no DB →
 * INTERNAL_SERVER_ERROR.
 */
import { TRPCError } from "@trpc/server";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";

import { claimReserves } from "../../drizzle/schema";
import { claimsPayments, premiums } from "../../drizzle/schema.additions";
import { systemConfig } from "../../drizzle/schema";
import { auditLog } from "../../drizzle/schema";
import { adminProcedure, router } from "../_core/trpc";
import { getDb } from "../db";
import { computeGiveback, GIVEBACK_MAX_EXPENSE_RATIO_BPS } from "../lib/communityGiveback";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export const GIVEBACK_CONFIG_KEY = "giveback.expenseRatioBps";
export const GIVEBACK_DEFAULT_EXPENSE_RATIO_BPS = 2500; // 25%

async function requireDb(): Promise<Db> {
  const d = await getDb();
  if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
  return d;
}

/** Load the expense ratio. Absent → conservative default; malformed → throw. */
async function loadExpenseRatioBps(db: Db): Promise<number> {
  const [row] = await db
    .select({ value: systemConfig.value })
    .from(systemConfig)
    .where(eq(systemConfig.key, GIVEBACK_CONFIG_KEY))
    .limit(1);
  if (!row) return GIVEBACK_DEFAULT_EXPENSE_RATIO_BPS;
  const parsed = Number(row.value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > GIVEBACK_MAX_EXPENSE_RATIO_BPS) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `giveback_config_malformed: systemConfig '${GIVEBACK_CONFIG_KEY}' value '${row.value}' is not a valid basis-point ratio — fail-loud`,
    });
  }
  return Math.round(parsed);
}

export const communityGivebackRouter = router({
  /**
   * Giveback pool summary from real books. Exact-kobo throughout:
   * naira numeric strings are converted with Math.round(v × 100) — the same
   * convention as the W45a quota-share capacity math.
   */
  givebackPool: adminProcedure
    .input(z.object({}).optional())
    .query(async ({ ctx }) => {
      const db = await requireDb();

      const [premRow] = await db
        .select({ total: sql<string>`COALESCE(SUM(${premiums.amount}::numeric), 0)` })
        .from(premiums)
        .where(eq(premiums.status, "paid"));
      const premiumsCollectedKobo = Math.round(Number(premRow?.total ?? 0) * 100);

      const [payRow] = await db
        .select({ total: sql<string>`COALESCE(SUM(${claimsPayments.amount}::numeric), 0)` })
        .from(claimsPayments)
        .where(eq(claimsPayments.status, "processed"));
      const claimsPaidKobo = Math.round(Number(payRow?.total ?? 0) * 100);

      // Reserves: net outstanding = sum of reserve movements (initial adds,
      // settled_reserve_consumed rows record 0.00 — netting is built into
      // the ledger by construction).
      const [resRow] = await db
        .select({ total: sql<string>`COALESCE(SUM(${claimReserves.reserveAmount}::numeric), 0)` })
        .from(claimReserves);
      const reservesHeldKobo = Math.max(0, Math.round(Number(resRow?.total ?? 0) * 100));

      const expenseRatioBps = await loadExpenseRatioBps(db);
      const result = computeGiveback({
        premiumsCollectedKobo,
        claimsPaidKobo,
        reservesHeldKobo,
        expenseRatioBps,
      });

      // Audit — read-only computation, but the computation itself is
      // governance-relevant (who looked at the giveback pool, and when).
      try {
        await db.insert(auditLog).values({
          action: "GIVEBACK_POOL_COMPUTED",
          resource: "giveback",
          resourceId: "pool",
          agentId: ctx.user?.id ?? null,
          metadata: {
            premiumsCollectedKobo,
            claimsPaidKobo,
            reservesHeldKobo,
            expenseRatioBps,
            poolKobo: result.poolKobo,
            isLossMaking: result.isLossMaking,
          },
          createdAt: new Date(),
        });
      } catch (err) {
        // Non-blocking audit (insuranceWorkflows.emitAuditLog precedent);
        // loud marker so a dropped audit row is greppable.
        console.error("[communityGiveback-LOUD] audit insert failed:", err);
      }

      return {
        premiumsCollectedKobo,
        claimsPaidKobo,
        reservesHeldKobo,
        expenseRatioBps,
        expenseAllowanceKobo: result.expenseAllowanceKobo,
        poolKobo: result.poolKobo,
        lossRatioBps: result.lossRatioBps,
        isLossMaking: result.isLossMaking,
        configKey: GIVEBACK_CONFIG_KEY,
      };
    }),
});
