/**
 * chatwootOutbound.ts — 2026-12-05 (W49): outbound Chatwoot sync.
 * chatwootOut.sendReply posts a staff message BACK to a Chatwoot
 * conversation (Chatwoot REST API), closing the W46 inbound-only gap.
 *
 * FAIL-CLOSED BY DESIGN:
 *   - Missing CHATWOOT_BASE_URL / CHATWOOT_API_TOKEN / CHATWOOT_ACCOUNT_ID →
 *     PRECONDITION_FAILED ("not configured"), never a fabricated success;
 *   - Non-2xx provider response → throw with status + first 200 chars, no
 *     swallowed errors;
 *   - The caller must supply the REAL conversationId from Chatwoot; nothing
 *     is invented.
 */

export interface ChatwootConfig {
  baseUrl: string;
  apiToken: string;
  accountId: string;
}

export class ChatwootNotConfiguredError extends Error {
  readonly code = "PRECONDITION_FAILED" as const;
  constructor(public readonly missing: string[]) {
    super(`Chatwoot outbound not configured (missing: ${missing.join(", ")})`);
  }
}

export class ChatwootSendError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
  }
}

/** Read config from env; fail-closed on any missing piece. Pure. */
export function loadChatwootConfig(env: {
  CHATWOOT_BASE_URL?: string;
  CHATWOOT_API_TOKEN?: string;
  CHATWOOT_ACCOUNT_ID?: string;
}): ChatwootConfig {
  const missing: string[] = [];
  if (!env.CHATWOOT_BASE_URL) missing.push("CHATWOOT_BASE_URL");
  if (!env.CHATWOOT_API_TOKEN) missing.push("CHATWOOT_API_TOKEN");
  if (!env.CHATWOOT_ACCOUNT_ID) missing.push("CHATWOOT_ACCOUNT_ID");
  if (missing.length > 0) throw new ChatwootNotConfiguredError(missing);
  const baseUrl = env.CHATWOOT_BASE_URL!.replace(/\/+$/, "");
  return { baseUrl, apiToken: env.CHATWOOT_API_TOKEN!, accountId: env.CHATWOOT_ACCOUNT_ID! };
}

/**
 * Post a message to a Chatwoot conversation. Returns the provider message id
 * (or null when the provider response carries no id — surfaced honestly).
 */
export async function postChatwootMessage(
  config: ChatwootConfig,
  conversationId: number,
  content: string
): Promise<{ providerMessageId: number | null; conversationId: number }> {
  const url = `${config.baseUrl}/api/v1/accounts/${config.accountId}/conversations/${conversationId}/messages`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      api_access_token: config.apiToken,
    },
    body: JSON.stringify({ content, message_type: "outgoing", private: false }),
  });
  if (!res.ok) {
    const body = (await res.text().catch(() => "")).slice(0, 200);
    throw new ChatwootSendError(res.status, `Chatwoot POST failed (${res.status}): ${body}`);
  }
  const json = (await res.json().catch(() => ({}))) as { id?: number };
  return { providerMessageId: typeof json.id === "number" ? json.id : null, conversationId };
}
