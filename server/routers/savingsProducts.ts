import { z } from "zod";
import { router, protectedProcedure } from "../_core/trpc";
import { getDb } from "../db";
import { eq, desc, sql, count, sum, and, asc } from "drizzle-orm";
import {
  transactions,
  auditLog,
  savingsProducts,
  savingsAccounts,
  savingsLedger,
  customers,
  agents,
} from "@schema";
import { TRPCError } from "@trpc/server";

// ── Middleware Integration (Sprint 44) ──────────────────────────────
import { publishEvent, type KafkaTopic } from "../kafkaClient";
// 2026-11-29 (W1-S): agent_session resolution for the savings money-path
// authorization gate below (same import style as routers/kyc.ts:59).
import { getAgentFromCookie } from "../middleware/agentAuth.js";
import { cacheSet, cacheGet } from "../redisClient";
import { tbCreateTransfer } from "../tbClient";
import { fluvioProduce } from "../fluvio";
import { permifyCheck } from "../_core/permify";
import type { TrpcContext } from "../_core/context";

// ── 2026-11-29 (W1-S): Savings money-path authorization ─────────────────────
// bizrules-audit Top-20 #1 (CRITICAL): deposit/withdraw previously accepted any
// accountId from ANY authenticated caller with zero ctx use — an IDOR on a
// funds path (any user could post withdrawals against ANY savings account).
// The acting principal is now DERIVED from the session, never from
// caller-supplied identity fields:
//
//   staff  (users.role admin|supervisor) — back-office/teller ops; may post to
//          any account. An explicit input.agentId is accepted as the DECLARED
//          collecting agent (attribution for float continuity only).
//   agent  (agent_session cookie via getAgentFromCookie) — field collection;
//          may post ONLY to accounts assigned to them
//          (savings_accounts.agentId = their agents.id). An input.agentId that
//          disagrees with the session is FORBIDDEN (resolveAgentScope
//          semantics, server/middleware/agentAuth.ts:205).
//   member (customers.keycloakSub = String(ctx.user.id),
//          memberPolicies.resolveSessionCustomer pattern) — self-service; may
//          post ONLY to their OWN accounts (savings_accounts.customerId =
//          their customers.id). input.agentId is IGNORED for members (never
//          trusted; members have no collecting agent).
//
// Everything else is FORBIDDEN (fail-closed). Ownership/assignment mismatch is
// FORBIDDEN; a nonexistent account is NOT_FOUND.
type SavingsActor =
  | { kind: "staff"; userId: number; declaredAgentId: number | null }
  | { kind: "agent"; userId: number; agentId: number }
  | { kind: "member"; userId: number; customerId: number };

type DrizzleDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

async function resolveSavingsActor(
  ctx: TrpcContext,
  db: DrizzleDb,
  inputAgentId: number | undefined
): Promise<SavingsActor> {
  const user = ctx.user; // protectedProcedure guarantees non-null
  if (!user) {
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Login required" });
  }
  if (user.role === "admin" || user.role === "supervisor") {
    return {
      kind: "staff",
      userId: user.id,
      declaredAgentId: inputAgentId ?? null,
    };
  }
  const sessionAgent = await getAgentFromCookie(ctx.req);
  if (sessionAgent) {
    if (inputAgentId != null && inputAgentId !== sessionAgent.id) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Session agent does not match the supplied agentId",
      });
    }
    return { kind: "agent", userId: user.id, agentId: sessionAgent.id };
  }
  const [customer] = await db
    .select({ id: customers.id })
    .from(customers)
    .where(eq(customers.keycloakSub, String(user.id)))
    .limit(1);
  if (customer) {
    return { kind: "member", userId: user.id, customerId: customer.id };
  }
  throw new TRPCError({
    code: "FORBIDDEN",
    message:
      "Savings money movements require a staff role, an active agent session, or an account-owning customer profile",
  });
}

/**
 * 2026-11-29 (W1-S): ownership/assignment gate — the ONLY authority on whose
 * account this is. Members: account.customerId must be THEIR customers.id.
 * Agents: account.agentId must be THEIR agents.id (assigned book). Staff are
 * unrestricted (their role gate is the authorization). Fail-closed FORBIDDEN
 * on mismatch — caller-supplied customerId/memberId is never consulted
 * (there is no such input field anymore by design).
 */
function assertSavingsAccountAccess(
  actor: SavingsActor,
  account: { customerId: number | null; agentId: number | null }
): void {
  if (actor.kind === "member" && account.customerId !== actor.customerId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "You may only post to your own savings account",
    });
  }
  if (actor.kind === "agent" && account.agentId !== actor.agentId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Agents may only post to savings accounts assigned to them",
    });
  }
}

/**
 * 2026-11-29 (W1-S): the collecting agent recorded on a posting is DERIVED
 * from the resolved actor — agent session → their id; staff → their declared
 * attribution; member self-post → NULL (honest: no collecting agent). The
 * legacy float mirror instead uses the wallet party convention
 * (transactions.agentId = customer.id) for member self-posts so member
 * surfaces keep seeing their own rows (memberSavings.mySummary scoping), and
 * NULL for unattributed staff postings — the previous `?? input.accountId`
 * fallback wrote an ACCOUNT id into an AGENT-id column, polluting whichever
 * agent happened to share the number; that fallback is removed. Since
 * transactions.agentId is NOT NULL (schema.ts:386), a NULL mirror party means
 * the mirror row is SKIPPED: the mirror exists for float continuity and
 * member visibility only, and an unattributed head-office posting has no
 * float party — the savings_ledger row remains the complete system of record.
 */
function derivePostingIdentity(actor: SavingsActor): {
  ledgerAgentId: number | null;
  mirrorAgentId: number | null;
} {
  if (actor.kind === "agent")
    return { ledgerAgentId: actor.agentId, mirrorAgentId: actor.agentId };
  if (actor.kind === "staff")
    return {
      ledgerAgentId: actor.declaredAgentId,
      mirrorAgentId: actor.declaredAgentId,
    };
  return { ledgerAgentId: null, mirrorAgentId: actor.customerId };
}

export const savingsProductsRouter = router({
  listAccounts: protectedProcedure
    .input(
      z
        .object({
          limit: z.number().min(1).max(200).default(50),
          agentId: z.number().optional(),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      try {
        const db = (await getDb())!;
        // 2026-11-29 (W1-S): this was an UNSCOPED transactions select (read
        // IDOR — any authenticated user could dump/filter every row). The
        // caller's scope is now derived from the session: staff keep the
        // global view (optional agentId filter); agents are forced to their
        // own id (a disagreeing filter is FORBIDDEN); members are forced to
        // their own customers.id (wallet party convention); anything else is
        // FORBIDDEN via resolveSavingsActor.
        const actor = await resolveSavingsActor(ctx, db, input?.agentId);
        const conditions = [];
        if (actor.kind === "staff") {
          if (input?.agentId)
            conditions.push(eq(transactions.agentId, input.agentId));
        } else if (actor.kind === "agent") {
          conditions.push(eq(transactions.agentId, actor.agentId));
        } else {
          conditions.push(eq(transactions.agentId, actor.customerId));
        }
        const rows = await db
          .select()
          .from(transactions)
          .where(conditions.length ? and(...conditions) : undefined)
          .orderBy(desc(transactions.createdAt))
          .limit(input?.limit ?? 50);
        return { accounts: rows, total: rows.length };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),
  deposit: protectedProcedure
    .input(
      z.object({
        accountId: z.number(),
        amount: z.number().positive().max(10_000_000),
        agentId: z.number().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      // Fail-closed (W29 pattern): no DB → PRECONDITION_FAILED, never a
      // silent success on a money path.
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "savingsProducts.deposit requires the database; DATABASE_URL is not configured.",
        });
      }
      try {
        // 2026-11-29 (W1-S): derive the acting principal from the session and
        // authorize BEFORE any posting (IDOR fix — see resolveSavingsActor).
        const actor = await resolveSavingsActor(ctx, db, input.agentId);
        const { ledgerAgentId, mirrorAgentId } = derivePostingIdentity(actor);
        const ref = "SAV-" + crypto.randomUUID().slice(0, 12).toUpperCase();
        // 2026-11-27 (W31-B) dual-write cutover (design w30-design.md §6 Q2):
        // savings_ledger is now the SYSTEM OF RECORD for the savings domain
        // (honest entryType 'deposit'; savingsProducts.list/analytics read it
        // exclusively). The legacy transactions row is KEPT as a
        // float-continuity mirror inside the SAME DB transaction: the agent
        // float pipeline keys on transaction rows — transactions.ts:98
        // FLOAT_CREDIT_TYPES {"Premium Payment"}, the reversal handlers
        // (transactions.ts:1155/:1302), and agentFloatForecasting.ts:74
        // CASH_IN_TYPE — so dropping the mirror would silently remove
        // savings flows from agent float math (a funds-behavior change).
        // txTypeEnum has no honest "Savings Deposit" value (schema.ts:26-38)
        // and schema changes are out of scope, so the mirror keeps the
        // legacy float vocabulary; the honest savings record is the ledger.
        // One ref per money event, shared by both stores (traceability).
        const [entry] = await db.transaction(async tx => {
          // 2026-11-29 (W1-S): lock the account row (FOR UPDATE) and enforce
          // ownership + active-status INSIDE the posting transaction — the
          // lock also serializes concurrent posters so concurrent deposits/
          // withdrawals cannot interleave against a stale account state.
          const [account] = await tx
            .select({
              id: savingsAccounts.id,
              customerId: savingsAccounts.customerId,
              agentId: savingsAccounts.agentId,
              status: savingsAccounts.status,
            })
            .from(savingsAccounts)
            .where(eq(savingsAccounts.id, input.accountId))
            .for("update")
            .limit(1);
          if (!account) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Savings account not found",
            });
          }
          assertSavingsAccountAccess(actor, account);
          if (account.status !== "active") {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: `Savings account ${input.accountId} is ${account.status} — deposits require an active account`,
            });
          }
          const [posted] = await tx
            .insert(savingsLedger)
            .values({
              entryRef: ref,
              accountId: input.accountId,
              entryType: "deposit",
              amount: String(input.amount),
              // Ledger agentId is nullable and means "collecting agent" —
              // DERIVED from the session actor (W1-S), never from input.
              agentId: ledgerAgentId,
            })
            .returning();
          // 2026-11-29 (W1-S): derived identity (see derivePostingIdentity);
          // the old `input.agentId ?? input.accountId` fallback is gone, and
          // the mirror is only written when a real float/wallet party exists
          // (transactions.agentId is NOT NULL).
          if (mirrorAgentId !== null) {
            await tx.insert(transactions).values({
              agentId: mirrorAgentId,
              amount: String(input.amount),
              // 2026-11-28 (C3 port rewrite): ip's tx_type "Premium Payment" doesn't exist
              // in root's txTypeEnum; deposit mirror uses root "Cash In" (C2
              // D1/D4 reversal precedent in agentFloatForecasting.ts:62-73).
              type: "Cash In",
              status: "success",
              channel: "Cash",
              ref,
            });
          }
          await tx.insert(auditLog).values({
            // 2026-11-29 (W1-S): honest actor attribution on the money-path
            // audit row (previously the actor was never recorded).
            agentId: actor.userId,
            action: "savings_deposit",
            resource: "savings_ledger",
            resourceId: String(posted.id),
            status: "success",
            metadata: {
              accountId: input.accountId,
              amount: input.amount,
              type: "deposit",
              entryRef: ref,
              floatMirror: "transactions",
              actorKind: actor.kind,
              collectingAgentId: ledgerAgentId,
            },
          });
          return [posted];
        });
        return {
          id: entry.id, // ledger entry id — the system-of-record posting
          accountId: input.accountId,
          amount: input.amount,
          type: "deposit",
          ref,
          status: "success",
        };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),
  withdraw: protectedProcedure
    .input(
      z.object({
        accountId: z.number(),
        amount: z.number().positive().max(5_000_000),
        agentId: z.number().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      // Fail-closed (W29 pattern): no DB → PRECONDITION_FAILED, never a
      // silent success on a money path.
      const db = await getDb();
      if (!db) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "savingsProducts.withdraw requires the database; DATABASE_URL is not configured.",
        });
      }
      try {
        // 2026-11-29 (W1-S): derive the acting principal from the session and
        // authorize BEFORE any posting (IDOR fix — see resolveSavingsActor).
        const actor = await resolveSavingsActor(ctx, db, input.agentId);
        const { ledgerAgentId, mirrorAgentId } = derivePostingIdentity(actor);
        const ref = "SAV-W-" + crypto.randomUUID().slice(0, 12).toUpperCase();
        // 2026-11-27 (W31-B) dual-write cutover — mirror image of `deposit`
        // above (same design §6 Q2 rationale): savings_ledger 'withdrawal'
        // posting is the system of record; the transactions row is kept as
        // the float-continuity mirror (FLOAT_DEBIT_TYPES {"Claim Payout",
        // "Transfer"}, transactions.ts:97) inside the same DB transaction.
        // 2026-11-29 (W1-S): the "no overdraft check" caveat above is FIXED —
        // the withdrawal is rejected when it exceeds the ledger-derived
        // balance, checked under a FOR UPDATE row lock on the account so
        // concurrent withdrawals cannot both pass against a stale balance
        // (fail-closed funds rule).
        const [entry] = await db.transaction(async tx => {
          const [account] = await tx
            .select({
              id: savingsAccounts.id,
              customerId: savingsAccounts.customerId,
              agentId: savingsAccounts.agentId,
              status: savingsAccounts.status,
            })
            .from(savingsAccounts)
            .where(eq(savingsAccounts.id, input.accountId))
            .for("update")
            .limit(1);
          if (!account) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Savings account not found",
            });
          }
          assertSavingsAccountAccess(actor, account);
          if (account.status !== "active") {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: `Savings account ${input.accountId} is ${account.status} — withdrawals require an active account`,
            });
          }
          // Balance = deposits + interest credits − withdrawals (same
          // derivation as `list`, :333 pre-edit) — no balance column exists
          // by design (schema.ts:6733).
          const [bal] = await tx
            .select({
              balance: sql<string>`coalesce(sum(case when ${savingsLedger.entryType} = 'withdrawal' then -1 * ${savingsLedger.amount}::numeric else ${savingsLedger.amount}::numeric end), 0)`,
            })
            .from(savingsLedger)
            .where(eq(savingsLedger.accountId, input.accountId));
          const balance = Number(bal?.balance ?? 0);
          if (input.amount > balance) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: `Insufficient funds: withdrawal of ${input.amount} exceeds the available balance of ${balance} on savings account ${input.accountId}`,
            });
          }
          const [posted] = await tx
            .insert(savingsLedger)
            .values({
              entryRef: ref,
              accountId: input.accountId,
              entryType: "withdrawal",
              amount: String(input.amount),
              // 2026-11-29 (W1-S): DERIVED from the session actor, never input.
              agentId: ledgerAgentId,
            })
            .returning();
          // 2026-11-29 (W1-S): derived identity (see derivePostingIdentity);
          // the old `input.agentId ?? input.accountId` fallback is gone, and
          // the mirror is only written when a real float/wallet party exists
          // (transactions.agentId is NOT NULL).
          if (mirrorAgentId !== null) {
            await tx.insert(transactions).values({
              agentId: mirrorAgentId,
              amount: String(input.amount),
              // 2026-11-28 (C3 port rewrite): ip's tx_type "Claim Payout" doesn't exist
              // in root's txTypeEnum; withdrawal mirror uses root "Cash Out".
              type: "Cash Out",
              status: "success",
              channel: "Cash",
              ref,
            });
          }
          await tx.insert(auditLog).values({
            // 2026-11-29 (W1-S): honest actor attribution on the money-path
            // audit row (previously the actor was never recorded).
            agentId: actor.userId,
            action: "savings_withdrawal",
            resource: "savings_ledger",
            resourceId: String(posted.id),
            status: "success",
            metadata: {
              accountId: input.accountId,
              amount: input.amount,
              type: "withdrawal",
              entryRef: ref,
              floatMirror: "transactions",
              actorKind: actor.kind,
              collectingAgentId: ledgerAgentId,
            },
          });
          return [posted];
        });
        return {
          id: entry.id, // ledger entry id — the system-of-record posting
          accountId: input.accountId,
          amount: input.amount,
          type: "withdrawal",
          ref,
          status: "success",
        };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),
  getStats: protectedProcedure.query(async () => {
    try {
      const db = (await getDb())!;
      const [totals] = await db
        .select({ total: count(), volume: sum(transactions.amount) })
        .from(transactions)
        .limit(100);
      return {
        totalAccounts: 0,
        totalDeposits: Number(totals.total),
        totalVolume: Number(totals.volume ?? 0),
      };
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }),

  // ── Sprint 28 domain procedures ──
  // DD-LEGACY: previously returned a fabricated savings product, a fake
  // account with a ₦250,000 balance, and invented ₦50M/₦750M analytics.
  // Money-path reads must be real or loud.
  //
  // 2026-11-27 (W30): products + analytics are now REAL reads over the W30
  // savings domain (drizzle/schema.ts: savings_products, savings_accounts,
  // savings_ledger — migration 0047). Contract: client/src/pages/
  // SavingsProductsPage.tsx. Fail-closed PRECONDITION_FAILED when the DB is
  // unavailable (W29 taxCollection.analytics pattern) — a portal showing an
  // empty catalog because the DB is down is a silent-failure mode.
  // 2026-11-27 (W31-B): `list` is now also a REAL read (below), and
  // deposit/withdraw dual-write to savings_ledger (see their bodies).
  products: protectedProcedure.query(async () => {
    const database = await getDb();
    if (!database) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "savingsProducts.products requires the database; DATABASE_URL is not configured.",
      });
    }
    const rows = await database
      .select()
      .from(savingsProducts)
      .where(eq(savingsProducts.isActive, true))
      .orderBy(asc(savingsProducts.name));
    return {
      products: rows.map(r => ({
        id: r.id,
        name: r.name,
        type: r.type, // enum already display-cased
        description: r.description ?? "",
        minDeposit: Number(r.minDeposit), // pg returns numeric as string
        interestRate: r.interestRateBps / 100, // bps → percent p.a.
        lockPeriod:
          r.lockPeriodDays === 0 ? "None" : `${r.lockPeriodDays} days`,
        frequency: r.frequency,
      })),
    };
  }),
  // 2026-11-27 (W31-B): list is now a REAL read over the W30 savings domain —
  // one row per savings account, productName via the productId join,
  // customerName via the nullable customers link (walk-in thrift savers may
  // predate full KYC → LEFT JOIN), agentName via the nullable agents link.
  // balance is DERIVED from the append-only savings_ledger by design (no
  // balance column exists): deposits + interest credits − withdrawals.
  // Contract: client/src/pages/SavingsProductsPage.tsx accounts tab
  // (L171-191). The page also reuses this payload for its transactions tab
  // (L218-237), which expects per-posting fields (type, amount) that have no
  // per-account source — those keys are deliberately omitted and the page
  // renders them defensively (secondary badge, blank amount). targetAmount
  // (accounts tab) has no schema source either (no column anywhere in
  // drizzle/schema.ts) and is likewise omitted; the page guards with
  // `a.targetAmount?.toLocaleString()`.
  list: protectedProcedure
    .input(
      z
        .object({
          limit: z.number().min(1).max(200).default(50),
        })
        .optional()
    )
    .query(async ({ input, ctx }) => {
      const database = await getDb();
      if (!database) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "savingsProducts.list requires the database; DATABASE_URL is not configured.",
        });
      }
      // 2026-11-29 (W1-S, T1): this returned EVERY member's accounts
      // (names + balances) to ANY authenticated caller — the same IDOR class
      // fixed on deposit/withdraw. Scope is now derived from the session via
      // resolveSavingsActor: staff (admin|supervisor) see all; agents see
      // only accounts assigned to them; members see only their own; anything
      // else is FORBIDDEN.
      const actor = await resolveSavingsActor(ctx, database, undefined);
      const scopeCondition =
        actor.kind === "agent"
          ? eq(savingsAccounts.agentId, actor.agentId)
          : actor.kind === "member"
            ? eq(savingsAccounts.customerId, actor.customerId)
            : undefined; // staff: unrestricted
      const rows = await database
        .select({
          id: savingsAccounts.id,
          accountNo: savingsAccounts.accountNo,
          status: savingsAccounts.status,
          createdAt: savingsAccounts.createdAt,
          productName: savingsProducts.name,
          customerFirstName: customers.firstName,
          customerLastName: customers.lastName,
          agentName: agents.name,
          balance: sql<string>`coalesce(sum(case when ${savingsLedger.entryType} = 'withdrawal' then -1 * ${savingsLedger.amount}::numeric else ${savingsLedger.amount}::numeric end), 0)`,
        })
        .from(savingsAccounts)
        .innerJoin(
          savingsProducts,
          eq(savingsProducts.id, savingsAccounts.productId)
        )
        .leftJoin(customers, eq(customers.id, savingsAccounts.customerId))
        .leftJoin(agents, eq(agents.id, savingsAccounts.agentId))
        .leftJoin(savingsLedger, eq(savingsLedger.accountId, savingsAccounts.id))
        .where(scopeCondition)
        .groupBy(
          savingsAccounts.id,
          savingsProducts.name,
          customers.firstName,
          customers.lastName,
          agents.name
        )
        .orderBy(asc(savingsAccounts.id))
        .limit(input?.limit ?? 50);
      return {
        accounts: rows.map(r => ({
          id: r.id,
          accountNo: r.accountNo,
          customerName:
            r.customerFirstName != null
              ? `${r.customerFirstName} ${r.customerLastName ?? ""}`.trim()
              : null,
          productName: r.productName,
          balance: Number(r.balance), // pg returns numeric aggregates as string
          status: r.status,
          agentName: r.agentName ?? null,
          createdAt: r.createdAt,
        })),
      };
    }),
  analytics: protectedProcedure.query(async () => {
    const database = await getDb();
    if (!database) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "savingsProducts.analytics requires the database; DATABASE_URL is not configured.",
      });
    }
    // Ledger and accounts are independent axes — two aggregate round-trips,
    // no join. totalDeposits counts deposit postings only (withdrawals never
    // enter it); totalInterestPaid counts every interest_credit posting,
    // including those on since-closed accounts (a historical fact).
    const [money] = await database
      .select({
        totalDeposits: sql<string>`coalesce(sum(${savingsLedger.amount}) filter (where ${savingsLedger.entryType} = 'deposit'), 0)`,
        totalInterestPaid: sql<string>`coalesce(sum(${savingsLedger.amount}) filter (where ${savingsLedger.entryType} = 'interest_credit'), 0)`,
      })
      .from(savingsLedger);
    const [accts] = await database
      .select({
        activeAccounts: sql<number>`count(*) filter (where ${savingsAccounts.status} = 'active')::int`,
      })
      .from(savingsAccounts);
    return {
      totalDeposits: Number(money?.totalDeposits ?? 0),
      activeAccounts: Number(accts?.activeAccounts ?? 0),
      totalInterestPaid: Number(money?.totalInterestPaid ?? 0),
    };
  }),
});
