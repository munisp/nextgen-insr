/**
 * expertRouting.ts — W10-C (2026-12-01): Digital-First Self-Service + Human
 * Expert Routing.
 *
 * Philosophy: self-service is the default; an expert is engaged only when
 * value, risk, complexity, or an explicit member request demands it. The
 * triage engine is a PURE exported function (deterministic, unit-testable,
 * versioned dated constant) so rules are reviewable in code, not hidden in
 * data.
 *
 * Authz:
 *   - triage       protectedProcedure (service-facing; any authenticated)
 *   - myTasks      protectedProcedure (staff: assigned to caller)
 *   - queue        protectedProcedure (staff: domain-filtered queue)
 *   - claimTask    protectedProcedure (staff: atomic capacity-gated self-assign)
 *   - assign       adminProcedure      (admin: assign to specific expert)
 *   - updateStatus protectedProcedure (staff: legal transitions only)
 *   - resolve      protectedProcedure (staff: requires resolution_summary)
 *   - memberView   protectedProcedure (member: caller's own tasks only)
 *   - requestHuman protectedProcedure (member: ownership-verified)
 *
 * B3 TRAP AVOIDED: this router NEVER delegates into another router via
 * createCaller (financialProcedure prefix mismatch → FORBIDDEN). All DB
 * writes are direct; audit events are append-only local inserts.
 */
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";

import {
  claims,
  customers,
  expertCapacity,
  expertTaskEvents,
  expertTasks,
  policies,
  users,
} from "../../drizzle/schema";
import { adminProcedure, protectedProcedure, router } from "../_core/trpc";
import { getDb } from "../db";
import { enqueueOutboxEventBestEffort } from "../lib/outboxEmit";

// ── Types ────────────────────────────────────────────────────────────────────
type DbHandle = NonNullable<Awaited<ReturnType<typeof getDb>>>;

// ── Triage rules (versioned dated constant) ──────────────────────────────────
// 2026-12-01 (W10-C): these thresholds are the v1 triage rule set. Changing
// them changes the contract — bump the version date and update the unit
// tests.
const TRIAGE_VERSION = "2026-12-01-v1";

const VALUE_BANDS = {
  high_value_kobo: 50_000_000_00, // NGN 50m
  very_high_value_kobo: 200_000_000_00, // NGN 200m
} as const;

const FRAUD_SCORE_THRESHOLD = 0.7;

const COMPLEXITY_FLAGS: readonly string[] = [
  "fleet_multi_vehicle",
  "corporate_policy",
  "complex_endorsement",
  "reinsurance_ceded",
];

/** SLA windows per domain+priority (hours from creation). Dated config. */
const SLA_CONFIG: Record<
  string,
  Record<string, number>
> = {
  // 2026-12-01: NAICOM-aligned claim ack 24h / response 72h; servicing
  // and complaints are 48h normal, 24h high, 4h urgent; underwriting
  // is 72h normal, 48h high, 24h urgent.
  claims: { low: 72, normal: 48, high: 24, urgent: 4 },
  servicing: { low: 96, normal: 48, high: 24, urgent: 4 },
  complaints: { low: 96, normal: 48, high: 24, urgent: 4 },
  underwriting: { low: 120, normal: 72, high: 48, urgent: 24 },
  onboarding: { low: 120, normal: 72, high: 48, urgent: 24 },
};

// ── Input schemas ────────────────────────────────────────────────────────────
const domainSchema = z.enum([
  "underwriting",
  "claims",
  "servicing",
  "onboarding",
  "complaints",
]);

const prioritySchema = z.enum(["low", "normal", "high", "urgent"]);

const statusSchema = z.enum([
  "open",
  "assigned",
  "in_progress",
  "awaiting_member",
  "resolved",
  "cancelled",
]);

const subjectTypeSchema = z.enum([
  "claim",
  "policy",
  "quote",
  "customer",
  "general",
]);

// ── Triage engine (pure, exported, deterministic) ────────────────────────────

export interface TriageInput {
  domain: z.infer<typeof domainSchema>;
  subjectType: z.infer<typeof subjectTypeSchema>;
  subjectId: number;
  valueKobo?: number; // sum insured or claim amount in kobo
  fraudScore?: number; // 0..1
  riskFlags?: string[]; // e.g. ["cyber_tier_3", "abnormal_lab"]
  complexityFlags?: string[]; // e.g. ["fleet_multi_vehicle"]
  memberExplicitRequest?: boolean;
  vulnerableCustomer?: boolean;
}

export interface TriageResult {
  route: "self_service" | "expert";
  priority: z.infer<typeof prioritySchema>;
  reasons: string[];
  version: string;
}

/**
 * Deterministic triage: inputs → {route, priority, reasons}.
 * No DB calls, no side effects, no randomness. Versioned so rule changes
 * are auditable.
 */
export function computeTriage(input: TriageInput): TriageResult {
  const reasons: string[] = [];
  let priority: z.infer<typeof prioritySchema> = "normal";

  // Dated principle: explicit member request ALWAYS routes to expert.
  if (input.memberExplicitRequest) {
    reasons.push("member_explicitly_requested_human");
    priority = "high";
    return { route: "expert", priority, reasons, version: TRIAGE_VERSION };
  }

  // Value band
  if (input.valueKobo != null) {
    if (input.valueKobo >= VALUE_BANDS.very_high_value_kobo) {
      reasons.push("value_band_very_high");
      priority = "urgent";
    } else if (input.valueKobo >= VALUE_BANDS.high_value_kobo) {
      reasons.push("value_band_high");
      priority = bumpPriority(priority, "high");
    }
  }

  // Fraud / risk
  if (input.fraudScore != null && input.fraudScore >= FRAUD_SCORE_THRESHOLD) {
    reasons.push("fraud_score_above_threshold");
    priority = "urgent";
  }
  if (input.riskFlags && input.riskFlags.length > 0) {
    reasons.push(`risk_flags_present:${input.riskFlags.join(",")}`);
    priority = bumpPriority(priority, "high");
  }

  // Complexity
  const complexityHits = (input.complexityFlags || []).filter((f) =>
    COMPLEXITY_FLAGS.includes(f)
  );
  if (complexityHits.length > 0) {
    reasons.push(`complexity_flags:${complexityHits.join(",")}`);
    priority = bumpPriority(priority, "high");
  }

  // Vulnerable customer
  if (input.vulnerableCustomer) {
    reasons.push("vulnerable_customer");
    priority = bumpPriority(priority, "high");
  }

  const route = reasons.length > 0 ? "expert" : "self_service";
  return { route, priority, reasons, version: TRIAGE_VERSION };
}

function priorityToRank(p: z.infer<typeof prioritySchema>): number {
  return { low: 0, normal: 1, high: 2, urgent: 3 }[p];
}

function bumpPriority(
  current: z.infer<typeof prioritySchema>,
  floor: z.infer<typeof prioritySchema>
): z.infer<typeof prioritySchema> {
  return priorityToRank(current) >= priorityToRank(floor) ? current : floor;
}

// ── SLA helper ───────────────────────────────────────────────────────────────

function computeSlaDueAt(
  domain: z.infer<typeof domainSchema>,
  priority: z.infer<typeof prioritySchema>,
  from: Date = new Date()
): Date {
  const hours = SLA_CONFIG[domain]?.[priority] ?? SLA_CONFIG.servicing.normal;
  return new Date(from.getTime() + hours * 3_600_000);
}

// ── DB helpers ───────────────────────────────────────────────────────────────

async function requireDb(): Promise<DbHandle> {
  const d = await getDb();
  if (!d) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Expert routing requires the database; none is configured (fail-closed).",
    });
  }
  return d;
}

/** Append-only event insert — never updated, never deleted. */
async function appendEvent(
  d: DbHandle,
  taskId: number,
  event: string,
  actor: string,
  payload: Record<string, unknown> = {}
) {
  await d.insert(expertTaskEvents).values({
    taskId,
    event,
    actor,
    payload,
  });
}

/** Count active (non-terminal) tasks assigned to a user in a domain. */
async function countActiveTasks(
  d: DbHandle,
  userId: number,
  domain: z.infer<typeof domainSchema>
): Promise<number> {
  const [row] = await d
    .select({ count: sql<number>`COUNT(*)::int` })
    .from(expertTasks)
    .where(
      and(
        eq(expertTasks.assignedTo, userId),
        eq(expertTasks.domain, domain),
        inArray(expertTasks.status, ["open", "assigned", "in_progress", "awaiting_member"])
      )
    );
  return row?.count ?? 0;
}

/** Load capacity row for a user+domain. */
async function loadCapacity(
  d: DbHandle,
  userId: number,
  domain: z.infer<typeof domainSchema>
): Promise<typeof expertCapacity.$inferSelect | undefined> {
  const [row] = await d
    .select()
    .from(expertCapacity)
    .where(
      and(
        eq(expertCapacity.userId, userId),
        eq(expertCapacity.domain, domain)
      )
    )
    .limit(1);
  return row;
}

// ── Legal status transition matrix ───────────────────────────────────────────

export const EXPERT_TRANSITIONS: Record<string, readonly string[]> = {
  open: ["assigned", "in_progress", "cancelled"],
  assigned: ["in_progress", "cancelled"],
  in_progress: ["awaiting_member", "resolved", "cancelled"],
  awaiting_member: ["in_progress", "resolved", "cancelled"],
};

export function assertLegalTransition(
  from: string,
  to: string
): void {
  const allowed = EXPERT_TRANSITIONS[from];
  if (!allowed || !allowed.includes(to)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Illegal status transition: ${from} → ${to}. Allowed: ${allowed?.join(", ") || "none"}.`,
    });
  }
}

// ── Ownership helpers ────────────────────────────────────────────────────────

async function assertSubjectOwnership(
  d: DbHandle,
  subjectType: string,
  subjectId: number,
  userId: number
): Promise<void> {
  // For claims: claimantId = userId
  if (subjectType === "claim") {
    const [row] = await d
      .select({ claimantId: claims.claimantId })
      .from(claims)
      .where(eq(claims.id, subjectId))
      .limit(1);
    if (!row || row.claimantId !== userId) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Claim not found" });
    }
    return;
  }
  // For policies: customerId = userId (dual-space simplified: users.id only)
  if (subjectType === "policy") {
    const [row] = await d
      .select({ customerId: policies.customerId })
      .from(policies)
      .where(eq(policies.id, subjectId))
      .limit(1);
    if (!row || row.customerId !== userId) {
      throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
    }
    return;
  }
  // For other types, ownership is not verifiable here — fail closed.
  throw new TRPCError({
    code: "NOT_FOUND",
    message: `Subject ownership verification not available for type ${subjectType}`,
  });
}

// ── Member-view privacy projection ───────────────────────────────────────────

export function projectMemberTask(row: typeof expertTasks.$inferSelect, expert?: typeof users.$inferSelect) {
  return {
    id: row.id,
    domain: row.domain,
    status: row.status,
    priority: row.priority,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    slaDueAt: row.slaDueAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    // Privacy: member sees expert first name + role ONLY. No email, phone,
    // internal notes, staff identifiers.
    expert: expert
      ? {
          firstName: String(expert.name ?? "").split(" ")[0],
          role: expert.role,
        }
      : null,
    // Honest messaging
    withExpertSince: row.assignedAt,
  };
}

// ── Router ───────────────────────────────────────────────────────────────────

export const expertRoutingRouter = router({
  // ── 1. Triage (service-facing, idempotent) ─────────────────────────────────
  triage: protectedProcedure
    .input(
      z.object({
        domain: domainSchema,
        subjectType: subjectTypeSchema,
        subjectId: z.number().int().positive(),
        valueKobo: z.number().int().min(0).optional(),
        fraudScore: z.number().min(0).max(1).optional(),
        riskFlags: z.array(z.string()).optional(),
        complexityFlags: z.array(z.string()).optional(),
        memberExplicitRequest: z.boolean().optional(),
        vulnerableCustomer: z.boolean().optional(),
      })
    )
    .query(async ({ input, ctx }) => {
      const d = await requireDb();
      const decision = computeTriage(input);

      if (decision.route === "self_service") {
        return { route: "self_service" as const, decision };
      }

      // Idempotency: if an open task already exists for this (domain,
      // subjectType, subjectId), return it instead of creating a duplicate.
      const [existing] = await d
        .select()
        .from(expertTasks)
        .where(
          and(
            eq(expertTasks.domain, input.domain),
            eq(expertTasks.subjectType, input.subjectType),
            eq(expertTasks.subjectId, input.subjectId),
            inArray(expertTasks.status, ["open", "assigned", "in_progress", "awaiting_member"])
          )
        )
        .limit(1);

      if (existing) {
        return { route: "expert" as const, taskId: existing.id, decision, existing: true };
      }

      const slaDueAt = computeSlaDueAt(input.domain, decision.priority);
      const [inserted] = await d
        .insert(expertTasks)
        .values({
          domain: input.domain,
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          priority: decision.priority,
          status: "open",
          slaDueAt,
          tenantId: ctx.user?.tenantId ?? null,
        })
        .returning();

      await appendEvent(d, inserted.id, "triaged", `user:${ctx.user.id}`, {
        reasons: decision.reasons,
        version: decision.version,
      });
      await enqueueOutboxEventBestEffort(d, {
        aggregateId: String(inserted.id),
        aggregateType: "expert_task",
        eventType: "ExpertTaskCreated",
        topic: "insure.expert_routing.task_created",
        payload: {
          taskId: inserted.id,
          domain: input.domain,
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          priority: decision.priority,
          reasons: decision.reasons,
        },
      }); // (W13 2026-12-02)

      return { route: "expert" as const, taskId: inserted.id, decision, existing: false };
    }),

  // ── 2. Staff: my tasks ─────────────────────────────────────────────────────
  myTasks: protectedProcedure
    .input(
      z
        .object({
          domain: domainSchema.optional(),
          status: statusSchema.optional(),
          limit: z.number().int().min(1).max(100).default(50),
          offset: z.number().int().min(0).default(0),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const d = await requireDb();
      const userId = ctx.user.id;
      const scope = and(
        eq(expertTasks.assignedTo, userId),
        input?.domain ? eq(expertTasks.domain, input.domain) : undefined,
        input?.status ? eq(expertTasks.status, input.status) : undefined
      );
      const rows = await d
        .select()
        .from(expertTasks)
        .where(scope)
        .orderBy(asc(expertTasks.slaDueAt), desc(expertTasks.priority))
        .limit(input?.limit ?? 50)
        .offset(input?.offset ?? 0);
      return rows;
    }),

  // ── 3. Staff: queue (domain-filtered, unassigned + mine, SLA-ordered) ──────
  queue: protectedProcedure
    .input(
      z.object({
        domain: domainSchema,
        includeMine: z.boolean().default(true),
        limit: z.number().int().min(1).max(100).default(50),
        offset: z.number().int().min(0).default(0),
      })
    )
    .query(async ({ input, ctx }) => {
      const d = await requireDb();
      const userId = ctx.user.id;

      // SLA-breach projection at query time (SQL-level, no cron dependency).
      const now = new Date();
      const scope = and(
        eq(expertTasks.domain, input.domain),
        inArray(expertTasks.status, ["open", "assigned", "in_progress", "awaiting_member"]),
        input.includeMine ? undefined : sql`${expertTasks.assignedTo} IS DISTINCT FROM ${userId}`
      );

      const rows = await d
        .select({
          task: expertTasks,
          expertName: users.name,
          expertRole: users.role,
        })
        .from(expertTasks)
        .leftJoin(users, eq(users.id, expertTasks.assignedTo))
        .where(scope)
        .orderBy(
          // Breached first, then due-soon, then normal priority order
          sql`CASE WHEN ${expertTasks.slaDueAt} < ${now} THEN 0 ELSE 1 END`,
          asc(expertTasks.slaDueAt),
          desc(expertTasks.priority)
        )
        .limit(input.limit)
        .offset(input.offset);

      return rows.map((r) => ({
        ...r.task,
        slaBreached: r.task.slaDueAt ? new Date(r.task.slaDueAt) < now : false,
        slaDueSoon: r.task.slaDueAt
          ? new Date(r.task.slaDueAt).getTime() - now.getTime() < 4 * 3_600_000
          : false,
        expertName: r.expertName,
        expertRole: r.expertRole,
      }));
    }),

  // ── 4. Staff: claim task (atomic capacity-gated self-assign) ───────────────
  claimTask: protectedProcedure
    .input(z.object({ taskId: z.number().int().positive() }))
    .mutation(async ({ input, ctx }) => {
      const d = await requireDb();
      const userId = ctx.user.id;

      // Read task + capacity in one transaction scope (autocommit off would
      // be ideal; we use an optimistic atomic UPDATE … WHERE).
      const [task] = await d
        .select()
        .from(expertTasks)
        .where(eq(expertTasks.id, input.taskId))
        .limit(1);
      if (!task) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      if (task.status !== "open") {
        throw new TRPCError({
          code: "CONFLICT",
          message: `Task is not open (status=${task.status}) — already claimed or progressed.`,
        });
      }

      const cap = await loadCapacity(d, userId, task.domain);
      const maxConcurrent = cap?.maxConcurrent ?? 5;
      const activeCount = await countActiveTasks(d, userId, task.domain);
      if (activeCount >= maxConcurrent) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Capacity exceeded: you have ${activeCount} active tasks (max ${maxConcurrent}) in ${task.domain}.`,
        });
      }

      // Atomic race-safe update: only flip if still open.
      const [updated] = await d
        .update(expertTasks)
        .set({
          assignedTo: userId,
          status: "assigned",
          assignedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(expertTasks.id, input.taskId),
            eq(expertTasks.status, "open")
          )
        )
        .returning();

      if (!updated) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Task was claimed by another expert between check and update (race).",
        });
      }

      await appendEvent(d, input.taskId, "claimed", `user:${userId}`, {
        previousStatus: "open",
        activeCountAfter: activeCount + 1,
        maxConcurrent,
      });

      return updated;
    }),

  // ── 5. Admin: assign to specific expert ────────────────────────────────────
  assign: adminProcedure
    .input(
      z.object({
        taskId: z.number().int().positive(),
        expertUserId: z.number().int().positive(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await requireDb();
      const [task] = await d
        .select()
        .from(expertTasks)
        .where(eq(expertTasks.id, input.taskId))
        .limit(1);
      if (!task) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      if (task.status === "resolved" || task.status === "cancelled") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Cannot assign a ${task.status} task.`,
        });
      }

      const cap = await loadCapacity(d, input.expertUserId, task.domain);
      const maxConcurrent = cap?.maxConcurrent ?? 5;
      const activeCount = await countActiveTasks(d, input.expertUserId, task.domain);
      if (activeCount >= maxConcurrent) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: `Expert ${input.expertUserId} is at capacity (${activeCount}/${maxConcurrent}) in ${task.domain}.`,
        });
      }

      const [updated] = await d
        .update(expertTasks)
        .set({
          assignedTo: input.expertUserId,
          status: "assigned",
          assignedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(expertTasks.id, input.taskId))
        .returning();

      await appendEvent(d, input.taskId, "assigned", `user:${ctx.user.id}`, {
        toExpert: input.expertUserId,
        previousAssignee: task.assignedTo,
        activeCountAfter: activeCount + 1,
      });

      return updated;
    }),

  // ── 6. Staff: update status (legal transitions only) ───────────────────────
  updateStatus: protectedProcedure
    .input(
      z.object({
        taskId: z.number().int().positive(),
        status: statusSchema,
        note: z.string().max(1000).optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await requireDb();
      const [task] = await d
        .select()
        .from(expertTasks)
        .where(eq(expertTasks.id, input.taskId))
        .limit(1);
      if (!task) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }

      assertLegalTransition(task.status, input.status);

      const [updated] = await d
        .update(expertTasks)
        .set({
          status: input.status,
          updatedAt: new Date(),
        })
        .where(eq(expertTasks.id, input.taskId))
        .returning();

      await appendEvent(d, input.taskId, "status_changed", `user:${ctx.user.id}`, {
        from: task.status,
        to: input.status,
        note: input.note ?? null,
      });

      return updated;
    }),

  // ── 7. Staff: resolve (requires summary) ───────────────────────────────────
  resolve: protectedProcedure
    .input(
      z.object({
        taskId: z.number().int().positive(),
        resolutionSummary: z.string().min(20).max(4000),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await requireDb();
      const [task] = await d
        .select()
        .from(expertTasks)
        .where(eq(expertTasks.id, input.taskId))
        .limit(1);
      if (!task) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Task not found" });
      }
      assertLegalTransition(task.status, "resolved");

      const [updated] = await d
        .update(expertTasks)
        .set({
          status: "resolved",
          resolutionSummary: input.resolutionSummary,
          resolvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(expertTasks.id, input.taskId))
        .returning();

      await appendEvent(d, input.taskId, "resolved", `user:${ctx.user.id}`, {
        resolutionSummary: input.resolutionSummary,
      });
      await enqueueOutboxEventBestEffort(d, {
        aggregateId: String(input.taskId),
        aggregateType: "expert_task",
        eventType: "ExpertTaskResolved",
        topic: "insure.expert_routing.task_resolved",
        payload: {
          taskId: input.taskId,
          domain: task.domain,
          subjectType: task.subjectType,
          subjectId: task.subjectId,
          resolutionSummary: input.resolutionSummary,
        },
      }); // (W13 2026-12-02)

      return updated;
    }),

  // ── 8. Member: view own tasks (privacy whitelist) ──────────────────────────
  memberView: protectedProcedure
    .input(
      z
        .object({
          limit: z.number().int().min(1).max(50).default(20),
          offset: z.number().int().min(0).default(0),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const d = await requireDb();
      const userId = ctx.user.id;

      // Tasks where the member is the creator OR where the subject maps to
      // the member. For simplicity+honesty: we match createdByMember=true
      // tasks whose subject is a claim/policy the member owns. We also
      // include direct created_by member tasks.
      const claimTasks = await d
        .select({ task: expertTasks, expert: users })
        .from(expertTasks)
        .innerJoin(claims, eq(claims.id, expertTasks.subjectId))
        .leftJoin(users, eq(users.id, expertTasks.assignedTo))
        .where(
          and(
            eq(claims.claimantId, userId),
            eq(expertTasks.subjectType, "claim")
          )
        )
        .orderBy(desc(expertTasks.createdAt))
        .limit(input?.limit ?? 20)
        .offset(input?.offset ?? 0);

      const policyTasks = await d
        .select({ task: expertTasks, expert: users })
        .from(expertTasks)
        .innerJoin(policies, eq(policies.id, expertTasks.subjectId))
        .leftJoin(users, eq(users.id, expertTasks.assignedTo))
        .where(
          and(
            eq(policies.customerId, userId),
            eq(expertTasks.subjectType, "policy")
          )
        )
        .orderBy(desc(expertTasks.createdAt))
        .limit(input?.limit ?? 20)
        .offset(input?.offset ?? 0);

      const combined = [...claimTasks, ...policyTasks];
      // Deduplicate by task id (a task could match both claim and policy
      // joins if ids coincided — unlikely but safe).
      const seen = new Set<number>();
      const deduped = combined.filter((r) => {
        if (seen.has(r.task.id)) return false;
        seen.add(r.task.id);
        return true;
      });

      return deduped.map((r) => projectMemberTask(r.task, r.expert ?? undefined));
    }),

  // ── 9. Member: request human help (ownership-verified) ─────────────────────
  requestHuman: protectedProcedure
    .input(
      z.object({
        subjectType: subjectTypeSchema,
        subjectId: z.number().int().positive(),
        reason: z.string().min(5).max(1000),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await requireDb();
      const userId = ctx.user.id;

      // Ownership verification: member must own the subject.
      await assertSubjectOwnership(d, input.subjectType, input.subjectId, userId);

      // Idempotency: if an open task already exists for this subject, return it.
      const [existing] = await d
        .select()
        .from(expertTasks)
        .where(
          and(
            eq(expertTasks.subjectType, input.subjectType),
            eq(expertTasks.subjectId, input.subjectId),
            inArray(expertTasks.status, ["open", "assigned", "in_progress", "awaiting_member"])
          )
        )
        .limit(1);
      if (existing) {
        return { taskId: existing.id, existing: true };
      }

      const domain = subjectTypeToDomain(input.subjectType);
      const priority: z.infer<typeof prioritySchema> = "high"; // explicit human request
      const slaDueAt = computeSlaDueAt(domain, priority);

      const [inserted] = await d
        .insert(expertTasks)
        .values({
          domain,
          subjectType: input.subjectType,
          subjectId: input.subjectId,
          priority,
          status: "open",
          slaDueAt,
          createdByMember: true,
          createdBy: userId,
          tenantId: ctx.user?.tenantId ?? null,
        })
        .returning();

      await appendEvent(d, inserted.id, "member_requested_human", `member:${userId}`, {
        reason: input.reason,
      });

      return { taskId: inserted.id, existing: false };
    }),
});

function subjectTypeToDomain(
  st: z.infer<typeof subjectTypeSchema>
): z.infer<typeof domainSchema> {
  switch (st) {
    case "claim":
      return "claims";
    case "policy":
    case "quote":
      return "underwriting";
    default:
      return "servicing";
  }
}
