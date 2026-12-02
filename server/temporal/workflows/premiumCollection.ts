import { proxyActivities } from "@temporalio/workflow";
import type { AutopayScheduleInput } from "../../temporal";
const { runAutopaySweepActivity, runAutopayRetryPassActivity } = proxyActivities({
  startToCloseTimeout: "5 minutes",
  retry: { maximumAttempts: 3, initialInterval: "30s" },
});
export interface PremiumCollectionInput {
  sweepType?: "daily" | "retry";
  triggeredAt?: string;
  mandate?: AutopayScheduleInput;
}
export async function PremiumCollectionWorkflow(input: PremiumCollectionInput): Promise<{ charged: number; failed: number; deferred: number }> {
  if (input.sweepType === "retry") {
    const result = await runAutopayRetryPassActivity();
    return { charged: result.charged, failed: result.failed, deferred: result.deferred };
  }
  const result = await runAutopaySweepActivity();
  return { charged: result.charged, failed: result.failed, deferred: result.deferred };
}
