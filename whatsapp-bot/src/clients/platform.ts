// 2026-10-01 (R1a): Real client for the platform monolith's tRPC API.
// 2026-10-03 (W8-B2): transport + config DELEGATED to @insureportal/channel-core
// (generalized from this very file — same superjson wire format, same
// fail-fast config, same PlatformUnavailableError semantics, plus an
// x-channel-service attribution header). What stays here is whatsapp-specific:
//   - loadPlatformConfig(env) binds serviceName="whatsapp-bot" so the
//     fail-closed error messages name this service exactly as before;
//   - PlatformClient gains the catalog procedures this bot's motor-quote flow
//     uses (listMotorProducts / calculatePremium).
// Every call honestly propagates failure (PlatformUnavailableError) — callers
// must fail closed and never invent data.
import {
  PlatformClient as CorePlatformClient,
  PlatformConfig,
  PlatformConfigError,
  PlatformUnavailableError,
  loadPlatformConfig as coreLoadPlatformConfig,
} from "@insureportal/channel-core";

export { PlatformConfig, PlatformConfigError, PlatformUnavailableError };

/** Fail-fast env config; service identity is fixed to this bot. */
export function loadPlatformConfig(
  env: NodeJS.ProcessEnv = process.env
): PlatformConfig {
  return coreLoadPlatformConfig("whatsapp-bot", env);
}

export interface CatalogProduct {
  id: number;
  name: string | null;
  minPremium: string | null;
  maxCoverageAmount: string | null;
}

export interface PremiumCalculation {
  // Shape returned by insuranceProductCatalog.calculatePremium (superjson
  // `json` payload). We only rely on fields actually produced by the server.
  premium?: number;
  annualPremium?: number;
  currency?: string;
  [key: string]: unknown;
}

export class PlatformClient extends CorePlatformClient {
  /** List active motor insurance products from the real catalog. */
  async listMotorProducts(): Promise<CatalogProduct[]> {
    const result = await this.query<{ data: CatalogProduct[]; total: number }>(
      "insuranceProductCatalog.listProducts",
      { productType: "motor", isActive: true, limit: 5, offset: 0 }
    );
    if (!result || !Array.isArray(result.data)) {
      throw new PlatformUnavailableError(
        "platform catalog returned an unexpected shape"
      );
    }
    return result.data;
  }

  /** Compute a real premium quote for a product + sum insured. */
  async calculatePremium(
    productId: number,
    sumInsured: number
  ): Promise<PremiumCalculation> {
    return this.query<PremiumCalculation>(
      "insuranceProductCatalog.calculatePremium",
      { productId, sumInsured, durationMonths: 12, coverageType: "motor" }
    );
  }

  // ── 2026-12-01 (W8-A item 3): memberChannel surface (phone-scoped,
  // non-enumerating; amounts server-derived; REAL Paystack machinery).
  // Any failure propagates as PlatformUnavailableError — the engine fails
  // closed, it never invents amounts/links/statuses. ──────────────────────

  async channelPremiumDue(phone: string): Promise<ChannelPremiumDueResult> {
    const result = await this.query<ChannelPremiumDueResult>(
      "memberChannel.channelPremiumDue",
      { phone }
    );
    if (!result || typeof result.found !== "boolean" || !Array.isArray(result.due)) {
      throw new PlatformUnavailableError(
        "platform channelPremiumDue returned an unexpected shape"
      );
    }
    return result;
  }

  async channelPolicyLifecycle(phone: string): Promise<ChannelLifecycleResult> {
    const result = await this.query<ChannelLifecycleResult>(
      "memberChannel.channelPolicyLifecycle",
      { phone }
    );
    if (!result || typeof result.found !== "boolean" || !Array.isArray(result.policies)) {
      throw new PlatformUnavailableError(
        "platform channelPolicyLifecycle returned an unexpected shape"
      );
    }
    return result;
  }

  async channelInitiatePremiumPayment(params: {
    phone: string;
    premiumId: number;
    idempotencyKey: string;
  }): Promise<ChannelPaymentInit> {
    const result = await this.mutate<ChannelPaymentInit>(
      "memberChannel.channelInitiatePremiumPayment",
      params
    );
    if (!result || typeof result.reference !== "string" || typeof result.authorizationUrl !== "string") {
      throw new PlatformUnavailableError(
        "platform channelInitiatePremiumPayment returned an unexpected shape"
      );
    }
    return result;
  }

  async channelVerifyPremiumPayment(params: {
    phone: string;
    reference: string;
  }): Promise<ChannelPaymentVerify> {
    const result = await this.mutate<ChannelPaymentVerify>(
      "memberChannel.channelVerifyPremiumPayment",
      params
    );
    if (!result || typeof result.status !== "string") {
      throw new PlatformUnavailableError(
        "platform channelVerifyPremiumPayment returned an unexpected shape"
      );
    }
    return result;
  }

  async channelSubmitKycDocument(params: {
    phone: string;
    idDocType: string;
    idDocUrl: string;
    idDocNumber?: string;
  }): Promise<{ sessionId: number; status: string }> {
    const result = await this.mutate<{ sessionId: number; status: string }>(
      "memberChannel.channelSubmitKycDocument",
      params
    );
    if (!result || typeof result.sessionId !== "number") {
      throw new PlatformUnavailableError(
        "platform channelSubmitKycDocument returned an unexpected shape"
      );
    }
    return result;
  }

  // ── 2026-12-01 (W9-C item 5/F3): channel-scoped savings surface.
  // Wired to memberChannel.channelSavingsSummary / channelSavingsAccount
  // (phone→customer resolution, same fail-closed semantics as
  // channelPremiumDue). save_entry remains honest-unavailable because
  // memberSavings has no channel-safe deposit initiation procedure.

  /** Returns the member's savings summary (balance, total in/out). */
  async channelSavingsSummary(phone: string): Promise<{
    found: boolean;
    balance: number;
    totalIn: number;
    totalOut: number;
    currency: string;
    message?: string;
  }> {
    const result = await this.query<{
      found: boolean;
      balance: number;
      totalIn: number;
      totalOut: number;
      currency: string;
      message?: string;
    }>("memberChannel.channelSavingsSummary", { phone });
    if (!result || typeof result.found !== "boolean") {
      throw new PlatformUnavailableError(
        "platform channelSavingsSummary returned an unexpected shape"
      );
    }
    return result;
  }

  /** Returns the member's savings account metadata. */
  async channelSavingsAccount(phone: string): Promise<{
    found: boolean;
    firstName?: string;
    lastName?: string;
    status?: string;
    kycLevel?: string;
    message?: string;
  }> {
    const result = await this.query<{
      found: boolean;
      firstName?: string;
      lastName?: string;
      status?: string;
      kycLevel?: string;
      message?: string;
    }>("memberChannel.channelSavingsAccount", { phone });
    if (!result || typeof result.found !== "boolean") {
      throw new PlatformUnavailableError(
        "platform channelSavingsAccount returned an unexpected shape"
      );
    }
    return result;
  }

  async channelKycStatus(phone: string): Promise<{ found: boolean; status: string | null }> {
    const result = await this.query<{ found: boolean; status: string | null }>(
      "memberChannel.channelKycStatus",
      { phone }
    );
    if (!result || typeof result.found !== "boolean") {
      throw new PlatformUnavailableError(
        "platform channelKycStatus returned an unexpected shape"
      );
    }
    return result;
  }

  // 2026-12-02 W15: WhatsApp FNOL via phone-scoped channelFileClaim.
  async channelFileClaim(params: {
    phone: string;
    policyNumber: string;
    claimType: string;
    incidentDescription: string;
    claimedAmount: number;
    photos?: string[];
  }): Promise<{ claimId: number; claimNumber: string; status: string }> {
    const result = await this.mutate<{ claimId: number; claimNumber: string; status: string }>(
      "memberChannel.channelFileClaim",
      params
    );
    if (!result || typeof result.claimId !== "number") {
      throw new PlatformUnavailableError(
        "platform channelFileClaim returned an unexpected shape"
      );
    }
    return result;
  }
}

// 2026-12-01 (W8-A item 3): response shapes for the memberChannel surface.
export interface ChannelPremiumDueResult {
  found: boolean;
  due: Array<{
    premiumId: number;
    policyNumber: string | null;
    amount: string;
    currency: string;
    dueDate: string | Date | null;
  }>;
}

export interface ChannelLifecycleResult {
  found: boolean;
  policies: Array<{
    id: number;
    policyNumber: string;
    status: string;
    annualPremium: string | null;
    renewalDate: string | Date | null;
    endDate: string | Date | null;
  }>;
}

export interface ChannelPaymentInit {
  reference: string;
  authorizationUrl: string;
  amount: string;
  currency: string;
  policyNumber: string;
}

export interface ChannelPaymentVerify {
  reference: string;
  status: string;
  amount: string;
  currency: string;
  idempotent: boolean;
}
