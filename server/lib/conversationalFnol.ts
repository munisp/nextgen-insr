/**
 * conversationalFnol.ts — 2026-12-04 (W43b): Lemonade-inspired conversational
 * First Notice of Loss, adapted for USSD/WhatsApp where a form is impossible.
 *
 * This is the PURE dialogue state machine — no I/O, no DB, no channel code.
 * The Go USSD gateway and the WhatsApp bot drive it turn-by-turn; the
 * terminal action (actual claim insert) goes through the existing real
 * pipeline: ussdChannel.fnolSubmit → memberClaims.fileClaim →
 * insuranceWorkflows.fileClaim (lifecycle, dedup, doc-hash checks intact).
 * Nothing here creates a claim by itself — the state machine only collects
 * and validates; submission reuses the hardened path.
 *
 * Steps: policyNumber → incidentDate → description → amount → confirm.
 * USSD constraints honored: every prompt is short, every answer is a
 * single text input, dates accept DDMMYYYY or YYYY-MM-DD, confirm is 1/2.
 *
 * Fail-loud honesty: invalid input returns {error} with a re-prompt; the
 * collected payload is NEVER auto-submitted without an explicit "1"
 * confirmation; a future incident date or stale (>365d) incident is
 * rejected at collection time, not at claim adjudication time.
 */

export const FNOL_STEPS = ["policyNumber", "incidentDate", "description", "amount", "confirm"] as const;
export type FnolStep = (typeof FNOL_STEPS)[number];

export interface FnolCollected {
  policyNumber?: string;
  incidentDate?: string; // ISO YYYY-MM-DD
  description?: string;
  claimedAmountNaira?: number;
}

export interface FnolSession {
  step: FnolStep;
  collected: FnolCollected;
}

export interface FnolAction {
  session: FnolSession;
  /** Next prompt to show (when not done). */
  prompt?: string;
  /** Terminal, validated payload — present only after explicit confirm. */
  done?: {
    policyNumber: string;
    incidentDate: string;
    incidentDescription: string;
    claimedAmount: number;
    claimType: string;
  };
  /** Validation error — re-prompt the SAME step. */
  error?: string;
}

export const FNOL_MAX_INCIDENT_AGE_DAYS = 365;
export const FNOL_MAX_DESCRIPTION = 4000;
export const FNOL_MAX_AMOUNT_NAIRA = 50_000_000_000; // ₦50B — absurdity guard, not a product limit

export function startFnol(): FnolSession {
  return { step: "policyNumber", collected: {} };
}

function promptFor(step: FnolStep, c: FnolCollected): string {
  switch (step) {
    case "policyNumber": return "Enter your policy number:";
    case "incidentDate": return "Enter the incident date (DDMMYYYY or YYYY-MM-DD):";
    case "description": return "Briefly describe what happened:";
    case "amount": return "Enter the amount you are claiming (NGN):";
    case "confirm":
      return (
        `Confirm claim: Policy ${c.policyNumber}, incident ${c.incidentDate}, ` +
        `amount NGN ${c.claimedAmountNaira}. Reply 1 to submit, 2 to start over.`
      );
  }
}

/** Parse DDMMYYYY or YYYY-MM-DD into ISO date; validates calendar and window. */
export function parseIncidentDate(raw: string, now: Date = new Date()): string | null {
  const s = raw.trim();
  let iso: string;
  if (/^\d{8}$/.test(s)) {
    const d = Number(s.slice(0, 2));
    const m = Number(s.slice(2, 4));
    const y = Number(s.slice(4, 8));
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
    iso = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const dt = new Date(`${s}T00:00:00Z`);
    if (Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== s) return null;
    iso = s;
  } else {
    return null;
  }
  const dt = new Date(`${iso}T00:00:00Z`);
  if (dt.getTime() > now.getTime()) return null; // no future incidents
  const ageDays = (now.getTime() - dt.getTime()) / 86_400_000;
  if (ageDays > FNOL_MAX_INCIDENT_AGE_DAYS) return null; // stale incident
  return iso;
}

/** Advance the state machine one turn. Pure. */
export function nextFnolAction(session: FnolSession, input: string, now: Date = new Date()): FnolAction {
  const text = input.trim();
  const c = { ...session.collected };

  switch (session.step) {
    case "policyNumber": {
      if (text.length < 3 || text.length > 64) {
        return { session, error: "Policy number must be 3-64 characters. Try again." };
      }
      c.policyNumber = text;
      const ns: FnolSession = { step: "incidentDate", collected: c };
      return { session: ns, prompt: promptFor("incidentDate", c) };
    }
    case "incidentDate": {
      const iso = parseIncidentDate(text, now);
      if (!iso) {
        return { session, error: "Invalid date. Use DDMMYYYY or YYYY-MM-DD, not future, within 12 months." };
      }
      c.incidentDate = iso;
      const ns: FnolSession = { step: "description", collected: c };
      return { session: ns, prompt: promptFor("description", c) };
    }
    case "description": {
      if (text.length < 5) return { session, error: "Description too short (min 5 characters)." };
      if (text.length > FNOL_MAX_DESCRIPTION) return { session, error: "Description too long." };
      c.description = text;
      const ns: FnolSession = { step: "amount", collected: c };
      return { session: ns, prompt: promptFor("amount", c) };
    }
    case "amount": {
      const n = Number(text.replace(/[,₦\s]/g, ""));
      if (!Number.isFinite(n) || n <= 0) return { session, error: "Enter a valid positive amount (numbers only)." };
      if (n > FNOL_MAX_AMOUNT_NAIRA) return { session, error: "Amount too large — contact customer care." };
      c.claimedAmountNaira = Math.round(n);
      const ns: FnolSession = { step: "confirm", collected: c };
      return { session: ns, prompt: promptFor("confirm", c) };
    }
    case "confirm": {
      if (text === "2") {
        const fresh = startFnol();
        return { session: fresh, prompt: promptFor("policyNumber", fresh.collected) };
      }
      if (text !== "1") {
        return { session, error: "Reply 1 to submit or 2 to start over." };
      }
      if (!c.policyNumber || !c.incidentDate || !c.description || c.claimedAmountNaira == null) {
        // Corrupted session (missing collected fields) — fail loud, restart.
        const fresh = startFnol();
        return { session: fresh, error: "Session incomplete — starting over.", prompt: promptFor("policyNumber", fresh.collected) };
      }
      return {
        session: { step: "confirm", collected: c },
        done: {
          policyNumber: c.policyNumber,
          incidentDate: c.incidentDate,
          incidentDescription: c.description,
          claimedAmount: c.claimedAmountNaira,
          claimType: "general",
        },
      };
    }
  }
}
