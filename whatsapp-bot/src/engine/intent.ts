export type InsuranceIntent =
  | "greeting"
  | "buy_motor_insurance"
  | "buy_life_insurance"
  | "buy_health_insurance"
  | "buy_funeral_cover"
  | "file_claim"
  | "check_policy"
  | "pay_premium"
  | "renew_policy"
  | "update_policy"
  | "kyc_onboarding"
  | "get_quote"
  | "talk_to_agent"
  | "help"
  | "check_savings"
  | "save_entry"
  | "unknown";

interface IntentPattern {
  intent: InsuranceIntent;
  patterns: RegExp[];
}

export class InsuranceIntentClassifier {
  private intentPatterns: IntentPattern[] = [
    {
      intent: "greeting",
      patterns: [/^(hi|hello|hey|good (morning|afternoon|evening)|howdy)/i],
    },
    {
      intent: "buy_motor_insurance",
      patterns: [
        /\b(motor|car|vehicle|auto)\s*(insurance|cover|policy)/i,
        /\binsure\s*(my)?\s*(car|vehicle)/i,
        /\bthird\s*party/i,
        /\bcomprehensive\s*(cover|insurance)?/i,
      ],
    },
    {
      intent: "buy_life_insurance",
      patterns: [
        /\b(life|term)\s*(insurance|cover|policy)/i,
        /\blife\s*cover/i,
      ],
    },
    {
      intent: "buy_health_insurance",
      patterns: [
        /\b(health|medical|hospital)\s*(insurance|cover|plan)/i,
        /\bHMO/i,
      ],
    },
    {
      intent: "buy_funeral_cover",
      patterns: [
        /\b(funeral|burial|death)\s*(cover|insurance|plan)/i,
      ],
    },
    {
      intent: "file_claim",
      patterns: [
        /\b(file|make|submit|lodge|report)\s*(a)?\s*claim/i,
        /\b(accident|stolen|theft|fire|damage)/i,
        /\bmy\s*car\s*(hit|crash|accident|stolen)/i,
      ],
    },
    {
      intent: "check_policy",
      patterns: [
        /\b(check|view|see|status)\s*(my)?\s*polic/i,
        /\bpolicy\s*(status|details|number)/i,
      ],
    },
    {
      // 2026-12-01 (W8-A item 3, audit #7): policy lifecycle — renewals.
      intent: "renew_policy",
      patterns: [
        /\b(renew|renewal)(s)?\b/i,
        /\b(extend|continue)\s+(my\s+)?(policy|cover)/i,
      ],
    },
    {
      // 2026-12-01 (W8-A item 3, audit #7): policy lifecycle — endorsements.
      intent: "update_policy",
      patterns: [
        /\b(endorse|endorsement)(s)?\b/i,
        /\b(change|update|edit|amend)\s+(my\s+)?(policy|cover|details|beneficiary)/i,
      ],
    },
    {
      // 2026-12-01 (W8-A item 3, audit #7): "renew" moved OUT of this
      // pattern — renewals now route to the real policy-lifecycle surface
      // (renew_policy), whose patterns are checked BEFORE this one.
      intent: "pay_premium",
      patterns: [
        /\b(pay|payment)\s*(my)?\s*(premium|policy|insurance)/i,
        /\bhow\s*(much|to)\s*pay/i,
      ],
    },
    {
      // 2026-12-01 (W8-A item 3, audit #11): KYC document capture.
      intent: "kyc_onboarding",
      patterns: [
        /\b(kyc|verify\s*(my)?\s*(identity|account|me)|identity\s*verification)/i,
        /\b(submit|upload|send)\s+(my\s+)?(id|identity|document|nin|passport|driver)/i,
      ],
    },
    {
      intent: "get_quote",
      patterns: [
        /\b(quote|price|cost|how much)/i,
        /\bhow\s*much\s*(is|does|for)/i,
      ],
    },
    {
      intent: "talk_to_agent",
      patterns: [
        /\b(agent|human|person|speak|talk|call)\s*(to)?/i,
        /\bcustomer\s*(service|support|care)/i,
      ],
    },
    {
      // 2026-12-01 (W9-C item 5): savings intents. The channel-scoped
      // savings surface (memberChannel -> memberSavings.mySummary/myAccount)
      // does NOT yet exist — ticket T-W9C-WASAV. These intents are
      // registered so the classifier routes them correctly; the conversation
      // engine responds with an honest "not yet available" message.
      intent: "check_savings",
      patterns: [
        /\b(check|see|view|balance|how much)\s*(my)?\s*sav/i,
        /\b(savings?\s*(balance|account|status))/i,
      ],
    },
    {
      intent: "save_entry",
      patterns: [
        /\b(save|deposit|add|put)\s*(money|cash|funds?)\s*(to|into)?\s*sav/i,
        /\bsavings?\s*(deposit|entry|add)/i,
      ],
    },
    {
      intent: "help",
      patterns: [/\b(help|menu|options|what can you do)/i],
    },
  ];

  classify(text: string): InsuranceIntent {
    for (const { intent, patterns } of this.intentPatterns) {
      for (const pattern of patterns) {
        if (pattern.test(text)) {
          return intent;
        }
      }
    }
    return "unknown";
  }
}
