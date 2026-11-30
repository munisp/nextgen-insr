import { TRPCError } from "@trpc/server";
/**
 * F16: General Ledger & Double-Entry Accounting
 * GL entries, trial balance, journal posting, account reconciliation
 */
import { eq, desc, and, gte, lte, count, sum } from "drizzle-orm";
import { z } from "zod";

import { glEntries } from "@schema";

import { router, protectedProcedure } from "../_core/trpc";
import { getDb } from "../db";
import { nairaToKobo, koboToNaira } from "../lib/moneyKobo";

const ACCOUNT_TYPES = ["asset", "liability", "equity", "revenue", "expense"];
const GL_ACCOUNTS = [
  { code: "1000", name: "Cash & Bank", type: "asset" },
  { code: "1100", name: "Agent Float Receivable", type: "asset" },
  { code: "1200", name: "Commission Receivable", type: "asset" },
  { code: "2000", name: "Merchant Payable", type: "liability" },
  { code: "2100", name: "Agent Loan Payable", type: "liability" },
  { code: "2200", name: "Tax Payable (VAT)", type: "liability" },
  { code: "3000", name: "Retained Earnings", type: "equity" },
  { code: "4000", name: "Transaction Fee Revenue", type: "revenue" },
  { code: "4100", name: "Commission Revenue", type: "revenue" },
  { code: "4200", name: "Interest Income", type: "revenue" },
  { code: "5000", name: "Operating Expenses", type: "expense" },
  { code: "5100", name: "Agent Commission Expense", type: "expense" },
  { code: "5200", name: "Bank Charges", type: "expense" },
];

export const generalLedgerRouter = router({
  listEntries: protectedProcedure
    .input(
      z.object({
        page: z.number().default(1),
        limit: z.number().default(50),
        accountCode: z.string().optional(),
        entryType: z.enum(["debit", "credit"]).optional(),
        dateFrom: z.string().optional(),
        dateTo: z.string().optional(),
      })
    )
    .query(async ({ input }) => {
      try {
        const db = (await getDb())!;
        if (!db) return { items: [], total: 0 };
        const conditions = [];
        if (input.accountCode)
          conditions.push(eq(glEntries.accountCode, input.accountCode));
        if (input.entryType)
          conditions.push(eq(glEntries.entryType, input.entryType));
        // 2026-11-30 (W3-B fix1, missed-twin of the trialBalance bug):
        // the date filter constrained the entryType varchar with dates
        // (with @ts-expect-error suppressions hiding it). Now periodDate —
        // the real posting-date column.
        if (input.dateFrom)
          conditions.push(gte(glEntries.periodDate, new Date(input.dateFrom)));
        if (input.dateTo)
          conditions.push(lte(glEntries.periodDate, new Date(input.dateTo)));
        const where = conditions.length > 0 ? and(...conditions) : undefined;
        const items = await db
          .select()
          .from(glEntries)
          .where(where)
          .orderBy(desc(glEntries.createdAt))
          .limit(input.limit)
          .offset((input.page - 1) * input.limit);
        const [{ total }] = await db
          .select({ total: count() })
          .from(glEntries)
          .where(where)
          .limit(100);
        return { items, total };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),

  postJournalEntry: protectedProcedure
    .input(
      z.object({
        entries: z.array(
          z.object({
            accountCode: z.string(),
            accountName: z.string(),
            entryType: z.enum(["debit", "credit"]),
            amount: z.number().min(0.01),
            description: z.string(),
            reference: z.string().optional(),
          })
        ),
        narration: z.string(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      try {
        const db = (await getDb())!;
        if (!db) throw new Error("Database unavailable");
        // Validate double-entry: debits must equal credits.
        // 2026-11-30 (W3-B fix1): exact integer-kobo comparison (was a
        // float 0.01 epsilon).
        const totalDebitsKobo = input.entries
          .filter(e => e.entryType === "debit")
          .reduce((s, e) => s + nairaToKobo(e.amount), 0);
        const totalCreditsKobo = input.entries
          .filter(e => e.entryType === "credit")
          .reduce((s, e) => s + nairaToKobo(e.amount), 0);
        if (totalDebitsKobo !== totalCreditsKobo)
          throw new Error(
            `Debits (${koboToNaira(totalDebitsKobo)}) must equal credits (${koboToNaira(totalCreditsKobo)})`
          );
        // 2026-11-30 (W3-B fix1, bizrules-audit GL gaps): the insert
        // previously wrote PHANTOM columns (journalRef, narration,
        // entryDate, posted — none exist on gl_entries) with a double
        // `as any` suppression; every journal post threw at runtime. Now
        // the REAL schema columns: reference (NOT NULL — per-entry
        // reference, falling back to the journal ref), description
        // (narration appended), periodDate, postedBy.
        const journalRef = `JNL-${Date.now()}`;
        const records = input.entries.map(e => ({
          accountCode: e.accountCode,
          accountName: e.accountName,
          entryType: e.entryType as "debit" | "credit",
          amount: koboToNaira(nairaToKobo(e.amount)),
          description: `${e.description} — ${input.narration}`,
          reference: e.reference ?? journalRef,
          periodDate: new Date(),
          postedBy: ctx.user?.id ?? null,
        }));
        await db.insert(glEntries).values(records);
        return {
          journalRef,
          entriesPosted: records.length,
          totalDebits: Number(koboToNaira(totalDebitsKobo)),
          totalCredits: Number(koboToNaira(totalCreditsKobo)),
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

  trialBalance: protectedProcedure
    .input(
      z.object({
        dateFrom: z.string().optional(),
        dateTo: z.string().optional(),
      })
    )
    .query(async ({ input }) => {
      try {
        const db = (await getDb())!;
        if (!db)
          return {
            accounts: [] as any[],
            totalDebits: 0,
            totalCredits: 0,
            balanced: true,
          };
        // 2026-11-30 (W3-B, bizrules-audit — trialBalance wrong column):
        // the date filter previously constrained glEntries.entryType (the
        // debit/credit varchar) with DATES — silently matching nothing or
        // erroring. It now filters periodDate — the REAL posting-date
        // column per drizzle schema (W3-B fix1: my first pass used a
        // nonexistent entryDate column — falsified by the verifier; the
        // schema's actual columns are reference/description/periodDate).
        const conditions = [];
        if (input.dateFrom)
          conditions.push(gte(glEntries.periodDate, new Date(input.dateFrom)));
        if (input.dateTo)
          conditions.push(lte(glEntries.periodDate, new Date(input.dateTo)));
        const where = conditions.length > 0 ? and(...conditions) : undefined;
        const data = await db
          .select({
            accountCode: glEntries.accountCode,
            accountName: glEntries.accountName,
            entryType: glEntries.entryType,
            total: sum(glEntries.amount),
          })
          .from(glEntries)
          .where(where)
          .groupBy(
            glEntries.accountCode,
            glEntries.accountName,
            glEntries.entryType
          );
        // 2026-11-30 (W3-B, bizrules-audit — GL/trialBalance gaps): the
        // aggregation below was previously computed and then DISCARDED —
        // the endpoint returned `accounts: []` and totals reduced over the
        // STATIC GL_ACCOUNTS seed constant instead of the ledger. Now the
        // trial balance is computed from the actual journal rows
        // (glEntries — the PG GL is the ledger of record for accounting
        // journals; TB is the funds ledger of record — see report).
        // Accumulation in EXACT kobo (PG SUM() returns exact decimal
        // strings); balanced is an exact integer comparison, not a float
        // epsilon. Honest empty state: no postings → empty accounts,
        // zero totals, balanced=true, and `empty: true`.
        const accountMap = new Map<
          string,
          { code: string; name: string; debitsKobo: number; creditsKobo: number }
        >();
        for (const row of data) {
          const key = row.accountCode;
          if (!accountMap.has(key))
            accountMap.set(key, {
              code: row.accountCode,
              name: row.accountName,
              debitsKobo: 0,
              creditsKobo: 0,
            });
          const acc = accountMap.get(key)!;
          const amtKobo = nairaToKobo(row.total ?? "0");
          if (row.entryType === "debit") acc.debitsKobo += amtKobo;
          else acc.creditsKobo += amtKobo;
        }
        const accounts = [...accountMap.values()]
          .map(a => ({
            code: a.code,
            name: a.name,
            debits: Number(koboToNaira(a.debitsKobo)),
            credits: Number(koboToNaira(a.creditsKobo)),
            balance: Number(koboToNaira(a.debitsKobo - a.creditsKobo)),
          }))
          .sort((x, y) => x.code.localeCompare(y.code));
        const totalDebitsKobo = accounts.reduce((s, a) => s + nairaToKobo(a.debits), 0);
        const totalCreditsKobo = accounts.reduce((s, a) => s + nairaToKobo(a.credits), 0);
        return {
          accounts,
          totalDebits: Number(koboToNaira(totalDebitsKobo)),
          totalCredits: Number(koboToNaira(totalCreditsKobo)),
          // Balanced by construction: postJournal rejects unbalanced
          // journals (debits == credits enforced at write), so the sum of
          // the ledger's debits equals the sum of its credits exactly.
          balanced: totalDebitsKobo === totalCreditsKobo,
          empty: accounts.length === 0,
          asOf: input.dateTo ?? null,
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

  chartOfAccounts: protectedProcedure.query(() => GL_ACCOUNTS),
  accountTypes: protectedProcedure.query(() => ACCOUNT_TYPES),
});
