// 2026-10-03 (W8-B2): channel-core's ChannelEngine was evaluated for the
// dispatch pipeline and intentionally NOT adopted here (no force-fit):
// ChannelEngine models flat intent → handler dispatch, while this engine's
// behavior is whatsapp-specific multi-step flows (state.step machines,
// interactive button/list id mapping, "menu"/"0" reset, WhatsApp list/button
// reply rendering). Adopting it would change observable behavior, so the
// engine stays local; the store, redis client and platform client it uses
// ARE channel-core's (see src/lib/* and src/clients/platform.ts). Fed back as
// a channel-core API gap: no multi-step flow/step-machine support.
//
// 2026-10-03 (W8-B7) — honest close-out of that gap: channel-core now HAS
// first-class multi-step flow support (packages/channel-core/src/flows.ts,
// engine-integrated, tested). Adoption here is still DEFERRED, deliberately:
//   1. This engine's dispatch is not a plain step machine — it couples steps
//      with WhatsApp interactive button/list id normalization
//      (BUTTON_ID_INTENTS/BUTTON_ID_VALUES), where one inbound id both picks
//      an intent AND supplies a data value ("motor_tp" → "Third Party");
//      channel-core flows model intent selection and step answers as
//      separate phases, so mapping this would split one user gesture.
//   2. Terminal steps here are fail-closed platform calls with per-branch
//      recovery copy (motor step-3 invalid value → distinct "start again"
//      message AFTER reset; quote computed from two sequential catalog
//      calls). FlowDefinition.complete() covers async terminals, but the
//      mid-reset branching copy would need validator hooks that fire after
//      reset — not the engine's model.
//   3. The flows here are stable, short, fully tested (persistence.test.ts,
//      fabrication.test.ts), and already fail-closed; a rewrite onto the new
//      engine risks behavior drift for zero user-visible gain.
// Trigger to revisit: if a NEW whatsapp flow is added, implement it as a
// channel-core FlowDefinition and reassess migrating the old ones then.
import crypto from "node:crypto";

import { InsuranceIntentClassifier, InsuranceIntent } from "./intent";
import { PlatformClient, PlatformUnavailableError } from "../clients/platform";
// 2026-10-02 (C2-b11b12, audit B11): state shape + Redis store live in
// src/lib/conversationStore.ts (re-exported here for existing imports).
import {
  ConversationState,
  RedisConversationStore,
  CONVERSATION_IDLE_TIMEOUT_MS,
} from "../lib/conversationStore";

export { ConversationState, RedisConversationStore };

export interface BotResponse {
  text: string;
  buttons?: Array<{ id: string; title: string }>;
  list?: {
    title: string;
    sections: Array<{
      title: string;
      rows: Array<{ id: string; title: string; description?: string }>;
    }>;
  };
}

// 2026-10-01 (R1a): Honest fail-closed reply used whenever the platform
// backend cannot verify or execute a request. NEVER invent references,
// amounts, or statuses.
// 2026-10-01 (R-fix, finding 2): contact details come from env — never
// invent phone numbers or emails. When unset we refer honestly to
// "our support team" with no fabricated details and no SLA promises.
const SUPPORT_PHONE = process.env.SUPPORT_PHONE?.trim() || null;
const SUPPORT_EMAIL = process.env.SUPPORT_EMAIL?.trim() || null;

/** Honest "how to reach support" sentence fragment (no invented details). */
function supportContactLine(): string {
  const parts: string[] = [];
  if (SUPPORT_PHONE) parts.push(`call ${SUPPORT_PHONE}`);
  if (SUPPORT_EMAIL) parts.push(`email ${SUPPORT_EMAIL}`);
  return parts.length > 0
    ? `contact our support team — ${parts.join(" or ")}`
    : "contact our support team via the InsurePortal app";
}

const UNAVAILABLE_MESSAGE =
  "I couldn't verify that right now — please use the InsurePortal app or " +
  `${supportContactLine()}. Nothing has been registered or charged.`;

function logLoud(operation: string, phone: string, err?: unknown): void {
  console.error(
    `[whatsapp-bot] FAIL-CLOSED: ${operation} unavailable for ${phone}: ${
      err instanceof Error ? err.message : String(err ?? "no backend path")
    }`
  );
}

// 2026-10-01 (R1a): Interactive button/list reply ids previously fell through
// the regex classifier (underscores never match) and landed on "unknown".
// Map them explicitly so the real flows are reachable.
const BUTTON_ID_INTENTS: Record<string, InsuranceIntent> = {
  buy_motor: "buy_motor_insurance",
  buy_life: "buy_life_insurance",
  buy_health: "buy_health_insurance",
  buy_funeral: "buy_funeral_cover",
  check_policy: "check_policy",
  file_claim: "file_claim",
  pay_premium: "pay_premium",
  renew_policy: "renew_policy",
  update_policy: "update_policy",
  kyc_onboarding: "kyc_onboarding",
  talk_agent: "talk_to_agent",
};

const BUTTON_ID_VALUES: Record<string, string> = {
  motor_tp: "Third Party",
  motor_comp: "Comprehensive",
  motor_quote: "Quote",
  claim_accident: "Accident",
  claim_theft: "Theft",
  claim_other: "Other",
};

export class ConversationEngine {
  // 2026-10-02 (C2-b11b12, audit B11): state now persisted in Redis
  // (hash + idle TTL) via RedisConversationStore so restarts no longer wipe
  // multi-step conversations; in-memory only as a loudly-logged outage
  // fallback. See src/lib/conversationStore.ts.
  private store: RedisConversationStore;
  private classifier: InsuranceIntentClassifier;
  private platform: PlatformClient | null;

  constructor(
    classifier: InsuranceIntentClassifier,
    platform?: PlatformClient,
    store?: RedisConversationStore
  ) {
    this.classifier = classifier;
    this.platform = platform ?? null;
    this.store = store ?? new RedisConversationStore();
  }

  // 2026-12-01 (W8-A item 3, audit #11): optional media payload (the
  // whatsapp-claims-bot photo_upload idiom) so the KYC flow can capture a
  // document photo — the media URL is forwarded to the REAL memberChannel
  // KYC surface; nothing is adjudicated on this channel.
  async processMessage(
    phone: string,
    text: string,
    media?: { url?: string; kind?: string }
  ): Promise<BotResponse> {
    let state = await this.store.get(phone);
    if (!state || Date.now() - state.lastActive > CONVERSATION_IDLE_TIMEOUT_MS) {
      state = { phone, intent: null, step: 0, data: {}, lastActive: Date.now() };
    }
    state.lastActive = Date.now();

    // A photo arriving mid-KYC-capture is the document — handle before any
    // text dispatch (the text is empty for media-only messages).
    if (
      media?.url &&
      state.intent === "kyc_onboarding" &&
      state.step === 2
    ) {
      const response = await this.kycFlow(state, text, media.url);
      await this.store.set(state);
      return response;
    }

    const response = await this.dispatch(state, text);
    await this.store.set(state);
    return response;
  }

  private async dispatch(state: ConversationState, text: string): Promise<BotResponse> {
    const normalized = BUTTON_ID_VALUES[text] ?? text;

    if (normalized.toLowerCase() === "menu" || normalized === "0") {
      state.intent = null;
      state.step = 0;
      return this.mainMenu();
    }

    if (!state.intent || state.step === 0) {
      const intent = BUTTON_ID_INTENTS[text] ?? this.classifier.classify(normalized);
      state.intent = intent;
      state.step = 1;
      return this.handleIntent(state, normalized);
    }

    return this.continueFlow(state, normalized);
  }

  private mainMenu(): BotResponse {
    // 2026-10-01 (R1a): removed unverified hardcoded prices ("from ₦5,000/yr"
    // etc.) — prices must come from the real catalog or not be shown.
    return {
      text:
        "Welcome to *InsurePortal* \u{1F6E1}\n\n" +
        "How can I help you today?\n\n" +
        "Type a number or describe what you need:",
      list: {
        title: "Insurance Services",
        sections: [
          {
            title: "Buy Insurance",
            rows: [
              { id: "buy_motor", title: "Motor Insurance", description: "Third party & comprehensive" },
              { id: "buy_life", title: "Life Cover" },
              { id: "buy_funeral", title: "Funeral Cover" },
              { id: "buy_health", title: "Hospital Cash" },
            ],
          },
          {
            title: "Manage",
            rows: [
              { id: "check_policy", title: "Check My Policy" },
              { id: "file_claim", title: "File a Claim" },
              { id: "pay_premium", title: "Pay Premium" },
              { id: "renew_policy", title: "Renew Policy" },
              { id: "update_policy", title: "Update My Policy" },
              { id: "kyc_onboarding", title: "Verify My Identity" },
              { id: "talk_agent", title: "Talk to Agent" },
            ],
          },
        ],
      },
    };
  }

  private handleIntent(state: ConversationState, _text: string): BotResponse | Promise<BotResponse> {
    switch (state.intent) {
      case "greeting":
        state.intent = null;
        state.step = 0;
        return this.mainMenu();

      case "buy_motor_insurance":
        return {
          text: "*Motor Insurance* \u{1F697}\n\nWhich type of cover?",
          buttons: [
            { id: "motor_tp", title: "Third Party" },
            { id: "motor_comp", title: "Comprehensive" },
            { id: "motor_quote", title: "Get a Quote" },
          ],
        };

      case "buy_life_insurance":
      case "buy_health_insurance":
      case "buy_funeral_cover":
        // 2026-10-01 (R1a): no real purchase/quote flow exists on this channel
        // for these products — direct honestly instead of faking one.
        state.intent = null;
        state.step = 0;
        return {
          text:
            "That cover isn't available on WhatsApp yet.\n\n" +
            // 2026-10-01 (R-fix, finding 2): env-driven contact, no invented number.
            "You can buy it in the InsurePortal app, or " +
            `${supportContactLine()}.`,
        };

      case "file_claim":
        return {
          text: "I'm sorry to hear that. Let me help you file a claim.\n\nPlease enter your *policy number*:",
        };

      case "check_policy":
        return {
          text: "Please enter your *policy number* and I'll look it up for you:",
        };

      case "pay_premium":
        // 2026-12-01 (W8-A item 3, audit #3): the fail-closed stub is DEAD —
        // the member payment surface is now callable from this channel via
        // memberChannel (phone-scoped, amounts server-derived, REAL Paystack
        // link issuance). Fail-closed remains ONLY for genuinely unreachable
        // backends (PlatformUnavailableError → honest UNAVAILABLE_MESSAGE).
        return this.payPremiumStart(state);

      case "renew_policy":
        // 2026-12-01 (W8-A item 3, audit #7): real lifecycle surface.
        return this.policyLifecycleStart(state, "renewal");

      case "update_policy":
        // 2026-12-01 (W8-A item 3, audit #7): real lifecycle surface; the
        // endorsement FILING itself stays in the app (structured form +
        // documents) — the channel shows the real policy state, never a form
        // that goes nowhere.
        return this.policyLifecycleStart(state, "endorsement");

      case "kyc_onboarding":
        // 2026-12-01 (W8-A item 3, audit #11): document capture landing in
        // the SAME KYC state machine as web — never a channel-local pass.
        return this.kycStart(state);

      case "get_quote":
        // 2026-10-01 (R1a): route generic quote requests into the real
        // catalog-backed motor quote flow.
        state.intent = "buy_motor_insurance";
        return {
          text: "*Motor Insurance Quote* \u{1F697}\n\nWhich type of cover?",
          buttons: [
            { id: "motor_tp", title: "Third Party" },
            { id: "motor_comp", title: "Comprehensive" },
          ],
        };

      case "talk_to_agent":
        state.intent = null;
        state.step = 0;
        return {
          // 2026-10-01 (R-fix, finding 2): only real (env-configured) contact
          // channels are shown; the invented 15-minute callback SLA is removed.
          text:
            "I'll connect you with our support team.\n\n" +
            (SUPPORT_PHONE ? `\u{1F4DE} Call: ${SUPPORT_PHONE}\n` : "") +
            (SUPPORT_EMAIL ? `\u{1F4E7} Email: ${SUPPORT_EMAIL}\n` : "") +
            (SUPPORT_PHONE || SUPPORT_EMAIL
              ? "\nOur support team will assist you during business hours."
              : "Please reach our support team via the InsurePortal app during business hours."),
        };

      case "check_savings":
        // 2026-12-01 (W9-C item 5/F3): real savings summary via
        // memberChannel.channelSavingsSummary (phone→customer resolution).
        state.intent = null;
        state.step = 0;
        if (!this.platform) {
          return { text: UNAVAILABLE_MESSAGE };
        }
        try {
          const summary = await this.platform.channelSavingsSummary(state.phone);
          if (!summary.found) {
            return {
              text:
                "I couldn't find a savings account for this number. " +
                "If you already have an account, please use the InsurePortal app or " +
                supportContactLine() + ".",
            };
          }
          const fmt = (n: number) =>
            new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN" }).format(n);
          return {
            text:
              `*Savings Summary*

` +
              `Balance: ${fmt(summary.balance)}
` +
              `Total in: ${fmt(summary.totalIn)}
` +
              `Total out: ${fmt(summary.totalOut)}
` +
              `Settled transactions: ${summary.settledTransactions}`,
          };
        } catch (err) {
          logLoud("check_savings", state.phone, err);
          return { text: UNAVAILABLE_MESSAGE };
        }

      case "save_entry":
        // 2026-12-01 (W9-C item 5/F3): honest unavailable — memberSavings
        // has no channel-safe deposit initiation procedure (deposit lives in
        // savingsProducts.ts which requires an authenticated session). The
        // channel bridge for deposits is a deliberate boundary, not a gap.
        state.intent = null;
        state.step = 0;
        return {
          text:
            "Savings deposits on WhatsApp aren't available yet. " +
            "Please use the InsurePortal app or web portal to make a deposit.",
        };

      case "help":
        state.intent = null;
        state.step = 0;
        return this.mainMenu();

      default:
        state.intent = null;
        state.step = 0;
        return {
          text:
            "I didn't quite understand that. Here's what I can help with:\n\n" +
            "\u2022 Buy motor insurance\n" +
            "\u2022 File a claim\n" +
            "\u2022 Check your policy status\n" +
            "\u2022 Pay your premium\n\n" +
            "Type *menu* to see all options.",
        };
    }
  }

  private continueFlow(state: ConversationState, text: string): Promise<BotResponse> {
    switch (state.intent) {
      case "file_claim":
        return this.claimFlow(state, text);
      case "check_policy":
        return this.policyCheckFlow(state, text);
      case "pay_premium":
        return this.payPremiumFlow(state, text);
      case "kyc_onboarding":
        return this.kycFlow(state, text);
      case "buy_motor_insurance":
        return this.motorFlow(state, text);
      default:
        state.intent = null;
        state.step = 0;
        return Promise.resolve(this.mainMenu());
    }
  }

  private claimFlow(state: ConversationState, text: string): Promise<BotResponse> {
    if (state.step === 1) {
      state.data.policyNumber = text;
      state.step = 2;
      return Promise.resolve({
        text: "What type of claim?",
        buttons: [
          { id: "claim_accident", title: "Accident" },
          { id: "claim_theft", title: "Theft" },
          { id: "claim_other", title: "Other" },
        ],
      });
    }
    if (state.step === 2) {
      state.data.claimType = text;
      state.step = 3;
      return Promise.resolve({ text: "Please describe what happened:" });
    }
    if (state.step === 3) {
      state.data.description = text;
      state.step = 4;
      return Promise.resolve({
        text: "Please send a photo of the damage/incident (or type *skip*):",
      });
    }
    if (state.step === 4) {
      // Photo step: accept media or skip.
      if (text.toLowerCase() === "skip") {
        state.data.photos = [];
      } else {
        // Media URL would be populated by the webhook handler (not shown here).
        // For now, we treat any non-skip as proceeding without photos.
        state.data.photos = state.data.photos ?? [];
      }
      state.step = 5;
      return Promise.resolve({
        text: `Please confirm your claim details:\n\nPolicy: ${state.data.policyNumber}\nType: ${state.data.claimType}\nDescription: ${state.data.description}\n\nReply *CONFIRM* to submit or *CANCEL* to discard.`,
      });
    }
    if (state.step === 5) {
      if (text.toUpperCase() === "CONFIRM") {
        if (!this.platform) {
          state.intent = null;
          state.step = 0;
          return Promise.resolve({ text: UNAVAILABLE_MESSAGE });
        }
        try {
          const result = await this.platform.channelFileClaim({
            phone: state.phone,
            policyNumber: state.data.policyNumber as string,
            claimType: state.data.claimType as string,
            incidentDescription: state.data.description as string,
            claimedAmount: 0, // WhatsApp FNOL: amount collected later by adjuster
            photos: (state.data.photos as string[]) ?? [],
          });
          state.intent = null;
          state.step = 0;
          return {
            text:
              `*Claim Filed* ✅\n\n` +
              `Claim Number: ${result.claimNumber}\n` +
              `Status: ${result.status}\n\n` +
              `An adjuster will review and contact you if more information is needed.`,
          };
        } catch (err) {
          logLoud("file_claim submit", state.phone, err);
          state.intent = null;
          state.step = 0;
          return { text: UNAVAILABLE_MESSAGE };
        }
      }
      if (text.toUpperCase() === "CANCEL") {
        state.intent = null;
        state.step = 0;
        return { text: "Claim cancelled. Type *menu* anytime." };
      }
      return Promise.resolve({ text: "Reply *CONFIRM* to submit or *CANCEL* to discard." });
    }

    state.intent = null;
    state.step = 0;
    return Promise.resolve({ text: UNAVAILABLE_MESSAGE });
  }

  private policyCheckFlow(state: ConversationState, text: string): Promise<BotResponse> {
    // 2026-10-01 (R1a): previously returned a hardcoded "Active" status,
    // type, expiry and next payment for ANY policy number. There is no
    // backend procedure to look up an arbitrary policy by number from an
    // unauthenticated channel, so FAIL CLOSED with an honest message.
    state.intent = null;
    state.step = 0;
    logLoud(`check_policy (policy=${text})`, state.phone);
    return Promise.resolve({ text: UNAVAILABLE_MESSAGE });
  }

  private async motorFlow(state: ConversationState, text: string): Promise<BotResponse> {
    if (state.step === 1) {
      state.data.coverType = text;
      state.step = 2;
      return { text: "Enter your *vehicle registration number*:" };
    }
    if (state.step === 2) {
      state.data.vehicleReg = text;
      state.step = 3;
      return { text: "Enter your *vehicle value* in Naira:" };
    }
    state.intent = null;
    state.step = 0;

    // 2026-10-01 (R1a): previously fabricated a flat ₦5,000 premium and a
    // fake policy reference (NGA-MTR-...). Now the premium comes from the
    // REAL product catalog (insuranceProductCatalog.listProducts +
    // calculatePremium). Any failure fails closed — no invented numbers.
    const vehicleValue = Number(String(text).replace(/[^\d.]/g, ""));
    if (!Number.isFinite(vehicleValue) || vehicleValue <= 0) {
      return {
        text:
          "That doesn't look like a valid vehicle value. " +
          "Type *menu* to start again.",
      };
    }
    if (!this.platform) {
      logLoud("motor_quote", state.phone, "platform client not configured");
      return { text: UNAVAILABLE_MESSAGE };
    }
    try {
      const products = await this.platform.listMotorProducts();
      const product = products[0];
      if (!product) {
        throw new PlatformUnavailableError("catalog has no active motor product");
      }
      const calc = await this.platform.calculatePremium(product.id, vehicleValue);
      const premium = calc.premium ?? calc.annualPremium;
      if (typeof premium !== "number" || !(premium > 0)) {
        throw new PlatformUnavailableError(
          `catalog returned no usable premium: ${JSON.stringify(calc).slice(0, 200)}`
        );
      }
      const naira = new Intl.NumberFormat("en-NG", {
        style: "currency",
        currency: calc.currency === "NGN" || !calc.currency ? "NGN" : calc.currency,
        maximumFractionDigits: 2,
      }).format(premium);
      // NOTE: no policy reference is shown — a policy only exists after a real
      // purchase in the app. The quote itself is real (catalog-computed).
      return {
        text:
          `*Quote Ready* \u{1F4B0}\n\n` +
          `Vehicle: ${state.data.vehicleReg}\n` +
          `Cover: ${state.data.coverType}\n` +
          `Product: ${product.name ?? "Motor Insurance"}\n` +
          `Indicative premium: *${naira}/year*\n\n` +
          // 2026-10-01 (R-fix, finding 2): env-driven contact, no invented number.
          `To purchase, use the InsurePortal app or ${supportContactLine()}.`,
      };
    } catch (err) {
      logLoud("motor_quote", state.phone, err);
      return { text: UNAVAILABLE_MESSAGE };
    }
  }

  // ─── 2026-12-01 (W8-A item 3): payPremiumFlow (audit #3) ────────────────
  // REAL member payments over the memberChannel surface. Step machine:
  //   1 → list the member's REAL due premiums (amounts server-derived)
  //   2 → issue a REAL Paystack link (idempotent, ledger-claimed)
  //   3 → "I've paid" → REAL server-side verify → honest receipt / unpaid
  // Every backend failure fails closed with UNAVAILABLE_MESSAGE — amounts,
  // links and statuses are never invented.

  private async payPremiumStart(state: ConversationState): Promise<BotResponse> {
    if (!this.platform) {
      logLoud("pay_premium", state.phone);
      state.intent = null;
      state.step = 0;
      return { text: UNAVAILABLE_MESSAGE };
    }
    try {
      const due = await this.platform.channelPremiumDue(state.phone);
      if (!due.found) {
        state.intent = null;
        state.step = 0;
        return {
          text:
            "I couldn't find an account for this number. If you already have a policy, " +
            `please use the InsurePortal app or ${supportContactLine()}.`,
        };
      }
      if (due.due.length === 0) {
        state.intent = null;
        state.step = 0;
        return {
          text: "You have no premiums due right now. Type *menu* anytime to see what else I can do.",
        };
      }
      // Real picker rows — premiumId in the row id, amounts from the ledger.
      state.data.due = due.due.map(d => ({
        premiumId: d.premiumId,
        policyNumber: d.policyNumber,
        amount: d.amount,
        currency: d.currency,
      }));
      state.step = 1;
      return {
        text: "Here are your due premiums. Pick one to pay:",
        list: {
          title: "Due premiums",
          sections: [
            {
              title: "Premiums",
              rows: due.due.map(d => ({
                id: `payprem_${d.premiumId}`,
                title: `${d.policyNumber ?? "Policy"} — ₦${Number(d.amount).toLocaleString()}`,
                description: `Due ${d.dueDate ? new Date(d.dueDate).toLocaleDateString("en-NG") : "now"}`,
              })),
            },
          ],
        },
      };
    } catch (err) {
      logLoud("pay_premium list", state.phone, err);
      state.intent = null;
      state.step = 0;
      return { text: UNAVAILABLE_MESSAGE };
    }
  }

  private async payPremiumFlow(
    state: ConversationState,
    text: string
  ): Promise<BotResponse> {
    if (!this.platform) {
      logLoud("pay_premium flow", state.phone);
      state.intent = null;
      state.step = 0;
      return { text: UNAVAILABLE_MESSAGE };
    }
    if (state.step === 1) {
      const m = /^payprem_(\d+)$/.exec(text);
      const premiumId = m ? Number(m[1]) : NaN;
      const picked = (state.data.due as Array<{ premiumId: number }> | undefined)?.find(
        d => d.premiumId === premiumId
      );
      if (!picked) {
        return { text: "Please pick one of the listed premiums (or type *menu* to cancel)." };
      }
      try {
        const init = await this.platform.channelInitiatePremiumPayment({
          phone: state.phone,
          premiumId,
          // Per-attempt idempotency key (member portal pattern).
          idempotencyKey: crypto.randomUUID(),
        });
        state.data.reference = init.reference;
        state.data.amount = init.amount;
        state.data.currency = init.currency;
        state.step = 2;
        return {
          text:
            `*Payment link ready* 💳\n\n` +
            `Policy: ${init.policyNumber}\n` +
            `Amount: ₦${Number(init.amount).toLocaleString()} ${init.currency}\n\n` +
            `Pay here: ${init.authorizationUrl}\n\n` +
            `When you're done, type *paid* and I'll confirm with the gateway.`,
        };
      } catch (err) {
        logLoud("pay_premium initiate", state.phone, err);
        state.intent = null;
        state.step = 0;
        return { text: UNAVAILABLE_MESSAGE };
      }
    }
    if (state.step === 2) {
      if (!/^(paid|done|confirm)$/i.test(text.trim())) {
        return {
          text: "Once you've completed the payment at the link, type *paid* (or *menu* to cancel).",
        };
      }
      try {
        const verified = await this.platform.channelVerifyPremiumPayment({
          phone: state.phone,
          reference: String(state.data.reference),
        });
        state.intent = null;
        state.step = 0;
        if (verified.status === "success") {
          // Receipt (payment_confirmation equivalent for this channel):
          // amount + reference from the REAL gateway verification.
          return {
            text:
              `*Payment confirmed* ✅\n\n` +
              `Amount: ₦${Number(verified.amount).toLocaleString()} ${verified.currency}\n` +
              `Reference: ${verified.reference}\n\n` +
              `Your premium has been credited. Type *menu* anytime.`,
          };
        }
        return {
          text:
            `The gateway hasn't confirmed that payment yet (status: ${verified.status || "pending"}). ` +
            `If you completed it, wait a moment and type *paid* again — nothing is charged twice.`,
        };
      } catch (err) {
        logLoud("pay_premium verify", state.phone, err);
        state.intent = null;
        state.step = 0;
        return { text: UNAVAILABLE_MESSAGE };
      }
    }
    state.intent = null;
    state.step = 0;
    return { text: UNAVAILABLE_MESSAGE };
  }

  // ─── 2026-12-01 (W8-A item 3, audit #7): policy lifecycle ───────────────
  private async policyLifecycleStart(
    state: ConversationState,
    mode: "renewal" | "endorsement"
  ): Promise<BotResponse> {
    state.intent = null;
    state.step = 0;
    if (!this.platform) {
      logLoud("policy_lifecycle", state.phone);
      return { text: UNAVAILABLE_MESSAGE };
    }
    try {
      const life = await this.platform.channelPolicyLifecycle(state.phone);
      if (!life.found) {
        return {
          text:
            "I couldn't find an account for this number. If you already have a policy, " +
            `please use the InsurePortal app or ${supportContactLine()}.`,
        };
      }
      if (life.policies.length === 0) {
        return { text: "You have no policies yet. Type *menu* to browse cover options." };
      }
      const lines = life.policies.map(p => {
        const renewal = p.renewalDate
          ? new Date(p.renewalDate).toLocaleDateString("en-NG")
          : "—";
        const premium = p.annualPremium
          ? `₦${Number(p.annualPremium).toLocaleString()}/yr`
          : "premium on file";
        return `• ${p.policyNumber} (${p.status}) — renewal ${renewal}, ${premium}`;
      });
      if (mode === "renewal") {
        return {
          text:
            `*Your policies & renewals* 📄\n\n${lines.join("\n")}\n\n` +
            `To renew, pay the due premium right here — type *pay premium* and pick the policy. ` +
            `No premium due yet? The renewal appears automatically when it's time.`,
        };
      }
      return {
        text:
          `*Your policies* 📄\n\n${lines.join("\n")}\n\n` +
          `Changes to cover, beneficiaries or details are endorsements — they need a structured form, ` +
          `so they start in the InsurePortal app (Member → Policies → Endorsements). ` +
          `I never record a change I can't verify.`,
      };
    } catch (err) {
      logLoud("policy_lifecycle", state.phone, err);
      return { text: UNAVAILABLE_MESSAGE };
    }
  }

  // ─── 2026-12-01 (W8-A item 3, audit #11): KYC on WhatsApp ───────────────
  // Document capture lands in the SAME 9-state machine as web (session
  // "pending" via memberChannel.channelSubmitKycDocument) — adjudication
  // stays on the standard pipeline; this channel never marks anyone verified.
  private async kycStart(state: ConversationState): Promise<BotResponse> {
    state.step = 1;
    return {
      text:
        "Let's verify your identity. Which document will you use?\n\n" +
        "Reply with one of: *NIN*, *passport*, *drivers license*, *voters card*",
    };
  }

  private async kycFlow(
    state: ConversationState,
    text: string,
    mediaUrl?: string
  ): Promise<BotResponse> {
    if (state.step === 1) {
      const doc = text.trim().toLowerCase();
      const ok = ["nin", "passport", "drivers license", "driver's license", "voters card", "voter's card"];
      if (!ok.includes(doc)) {
        return {
          text: "Please reply with one of: *NIN*, *passport*, *drivers license*, *voters card*",
        };
      }
      state.data.idDocType = doc.replace("'s", "s"); // "driver's" → "drivers"
      state.step = 2;
      return {
        text: `Please send a clear *photo* of your ${state.data.idDocType} now.`,
      };
    }
    if (state.step === 2) {
      if (!mediaUrl) {
        return {
          text: "I need a *photo* of the document — please send it as an image (or type *menu* to cancel).",
        };
      }
      if (!this.platform) {
        logLoud("kyc_onboarding", state.phone);
        state.intent = null;
        state.step = 0;
        return { text: UNAVAILABLE_MESSAGE };
      }
      try {
        const submitted = await this.platform.channelSubmitKycDocument({
          phone: state.phone,
          idDocType: String(state.data.idDocType),
          idDocUrl: mediaUrl,
        });
        state.intent = null;
        state.step = 0;
        return {
          text:
            `*Document received* 📥\n\n` +
            `It's queued for the *same verification pipeline* as the app (session ${submitted.sessionId}) — ` +
            `I don't verify documents here myself. We'll notify you when review completes. ` +
            `Type *kyc status* anytime to check.`,
        };
      } catch (err) {
        logLoud("kyc_onboarding submit", state.phone, err);
        state.intent = null;
        state.step = 0;
        return { text: UNAVAILABLE_MESSAGE };
      }
    }
    state.intent = null;
    state.step = 0;
    return { text: UNAVAILABLE_MESSAGE };
  }
}
