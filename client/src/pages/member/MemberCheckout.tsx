/**
 * MemberCheckout.tsx — /member/checkout?quoteId=<id> (2026-12-01, W8-A item 1)
 *
 * The member quote→bind→pay journey, wired to REAL surfaces only:
 *   1. memberCheckout.checkoutSummary      — server-recorded quote + honest
 *      UW preview (would_refer is shown BEFORE any payment attempt).
 *   2. memberCheckout.bindQuoteForCheckout — the REAL bind path: W5-A gate
 *      (approved UW application OR canonical runUnderwritingCheck; ₦50m
 *      authority cap → durable referral). A referral is surfaced as
 *      "under review" — never spun, never fake-approved. On bind: policy
 *      "bound" + due premium ledger row (cover is NOT active until paid).
 *   3. memberPayments.initiatePremiumPayment / verifyPremiumPayment — the
 *      REAL Paystack machinery (server-derived amount, idempotency key).
 *   4. memberCheckout.syncCheckoutStatus   — post-verify sync; emits the
 *      one-time payment_confirmation notification server-side.
 *
 * Failure honesty: payment failure → bound-but-UNPAID policy (due premium
 * stays payable — no phantom cover); bind rejection → the server's
 * PRECONDITION_FAILED reason verbatim; quote consumed/expired → honest card.
 */
import { useState } from "react";
import { useLocation, useSearch } from "wouter";

import { trpc } from "@/lib/trpc";
import MemberLayout, {
  MemberError,
  MemberLoading,
  MemberSection,
} from "./MemberLayout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

const fmt = (n: number, currency = "NGN") =>
  new Intl.NumberFormat("en-NG", { style: "currency", currency }).format(n);

const fmtDate = (d: string | Date | null | undefined) =>
  d ? new Date(d).toLocaleDateString("en-NG") : "—";

type BindOutcome =
  | { kind: "idle" }
  | { kind: "referred"; message: string }
  | {
      kind: "bound";
      policyId: number;
      policyNumber: string;
      premiumId: number;
      premiumAmount: number;
    };

export default function MemberCheckout() {
  const search = useSearch();
  const [, navigate] = useLocation();
  const quoteId = Number(new URLSearchParams(search).get("quoteId"));

  const [bindOutcome, setBindOutcome] = useState<BindOutcome>({ kind: "idle" });
  const [payState, setPayState] = useState<{
    reference: string;
    authorizationUrl: string;
  } | null>(null);
  const [payError, setPayError] = useState<string | null>(null);
  const [finalState, setFinalState] = useState<string | null>(null);

  const summaryQuery = trpc.memberCheckout.checkoutSummary.useQuery(
    { quoteId },
    { retry: false, enabled: Number.isInteger(quoteId) && quoteId > 0 }
  );

  const syncMutation = trpc.memberCheckout.syncCheckoutStatus.useMutation({
    onSuccess: data => {
      setFinalState(
        data.paymentState === "paid"
          ? `Payment confirmed — policy ${data.policyNumber} is paid. Your policy documents are available electronically on the policy page.`
          : `Policy ${data.policyNumber ?? ""} is bound but not yet paid (premium status: ${data.premiumStatus ?? "due"}).`
      );
    },
    onError: err => setFinalState(err.message),
  });

  const verifyMutation = trpc.memberPayments.verifyPremiumPayment.useMutation({
    onSuccess: data => {
      if (data.status === "success") {
        // Sync the checkout (one-time payment_confirmation notification
        // server-side) and show the final honest state.
        syncMutation.mutate({ quoteId });
      } else {
        setFinalState(
          `Payment is not confirmed yet (gateway status: ${data.status}). Your policy is bound; the premium remains due.`
        );
      }
    },
    onError: err =>
      setFinalState(`Payment verification failed: ${err.message}`),
  });

  const payMutation = trpc.memberPayments.initiatePremiumPayment.useMutation({
    onSuccess: data => {
      setPayError(null);
      setPayState({
        reference: data.reference,
        authorizationUrl: data.authorizationUrl,
      });
    },
    onError: err => {
      setPayState(null);
      setPayError(err.message);
    },
  });

  const bindMutation = trpc.memberCheckout.bindQuoteForCheckout.useMutation({
    onSuccess: data => {
      setBindOutcome({
        kind: "bound",
        policyId: data.policyId,
        policyNumber: data.policyNumber,
        premiumId: data.premiumId,
        premiumAmount: data.premiumAmount,
      });
      // Kick off the REAL payment immediately after binding.
      payMutation.mutate({
        policyId: data.policyId,
        premiumId: data.premiumId,
        idempotencyKey: crypto.randomUUID(),
      });
    },
    onError: err => {
      // UW referral / decline / gate failure — surfaced verbatim, honestly.
      setBindOutcome({ kind: "referred", message: err.message });
    },
  });

  if (!Number.isInteger(quoteId) || quoteId <= 0) {
    return (
      <MemberLayout>
        <MemberError message="No quote selected. Pick a quote from your quotes page first." />
        <Button variant="outline" onClick={() => navigate("/member/quotes")}>
          Back to quotes
        </Button>
      </MemberLayout>
    );
  }

  if (summaryQuery.isLoading) {
    return (
      <MemberLayout>
        <MemberLoading />
      </MemberLayout>
    );
  }
  if (summaryQuery.error) {
    return (
      <MemberLayout>
        <MemberError message={summaryQuery.error.message} />
        <Button variant="outline" onClick={() => navigate("/member/quotes")}>
          Back to quotes
        </Button>
      </MemberLayout>
    );
  }

  const q = summaryQuery.data!;
  const startDate = new Date().toISOString().slice(0, 10);

  return (
    <MemberLayout>
      <MemberSection title="Your quote">
        <div className="space-y-1 text-sm">
          <p className="font-medium">{q.productName ?? `Product #${q.productId}`}</p>
          <p>
            Cover: {q.sumInsured != null ? fmt(q.sumInsured) : "—"} · Premium:{" "}
            {q.premiumAmount != null ? fmt(q.premiumAmount) : "—"} / year
          </p>
          <p className="text-muted-foreground">
            Quote valid until {fmtDate(q.validUntil)} · status {q.status}
          </p>
          {q.uwPreview === "would_refer" && (
            <Badge variant="outline" className="mt-1">
              Heads-up: this cover amount requires underwriter review before it
              can bind — binding will place your application under review.
            </Badge>
          )}
          {q.uwPreview === "approved" && (
            <Badge variant="outline" className="mt-1">
              Underwriting pre-approved
            </Badge>
          )}
        </div>
      </MemberSection>

      {bindOutcome.kind === "idle" && q.status === "pending" && (
        <Button
          onClick={() =>
            bindMutation.mutate({ quoteId, startDate })
          }
          disabled={bindMutation.isPending}
        >
          {bindMutation.isPending ? "Binding…" : "Bind cover & continue to payment"}
        </Button>
      )}

      {bindOutcome.kind === "referred" && (
        <MemberSection title="Under review">
          <p className="text-sm">{bindOutcome.message}</p>
          <p className="text-sm text-muted-foreground mt-2">
            No payment has been taken. Your quote stays pending and the
            referral is visible on your policies page — we'll notify you when
            underwriting decides.
          </p>
          <Button
            variant="outline"
            className="mt-2"
            onClick={() => navigate("/member/policies")}
          >
            View my policies
          </Button>
        </MemberSection>
      )}

      {bindOutcome.kind === "bound" && (
        <MemberSection title={`Policy ${bindOutcome.policyNumber} bound`}>
          <p className="text-sm">
            Your policy is <strong>bound</strong>. Cover activates when the
            premium ({fmt(bindOutcome.premiumAmount)}) is paid and confirmed.
          </p>
          {payError && (
            <p role="alert" className="text-sm text-destructive mt-2">
              Payment could not be initiated: {payError}. Your policy is bound
              and the premium remains due — you can pay it anytime from your
              payments page.
            </p>
          )}
          {payState && (
            <div className="text-sm border rounded-md p-3 mt-3 space-y-2">
              <p>
                Payment initiated. Reference:{" "}
                <span className="font-mono">{payState.reference}</span>
              </p>
              <div className="flex gap-2">
                <Button asChild size="sm">
                  <a
                    href={payState.authorizationUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Complete payment
                  </a>
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={verifyMutation.isPending || syncMutation.isPending}
                  onClick={() =>
                    verifyMutation.mutate({ reference: payState.reference })
                  }
                >
                  I've paid — verify
                </Button>
              </div>
            </div>
          )}
          {finalState && <p role="status" className="text-sm mt-3">{finalState}</p>}
          <Button
            variant="outline"
            className="mt-3"
            onClick={() =>
              navigate(`/member/policies/${bindOutcome.policyId}`)
            }
          >
            View policy & documents
          </Button>
        </MemberSection>
      )}
    </MemberLayout>
  );
}
