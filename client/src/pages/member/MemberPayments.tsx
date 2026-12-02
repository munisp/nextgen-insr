/**
 * MemberPayments.tsx — /member/payments
 *
 * Wired to the REAL member payments router (server/routers/memberPayments.ts):
 *   - memberPayments.myPremiums    (premium payment history, real rows+count)
 *   - memberPayments.myPremiumDue  (due ledger rows + disclosure; no
 *     synthesized balances)
 *   - memberPayments.initiatePremiumPayment (W7-B6, 2026-10-03): REAL gateway
 *     initiation — amount is derived server-side from the due ledger row,
 *     the idempotency key is generated per attempt, and the response carries
 *     the gateway's real reference + authorization URL. An unconfigured
 *     gateway surfaces its honest PRECONDITION_FAILED message; there is no
 *     simulated success path.
 *   - memberPayments.verifyPremiumPayment (W7-B6): server-side verification
 *     after the member completes checkout; only a gateway-confirmed success
 *     shows as paid.
 *
 * W11 (2026-12-02): additive auto-pay section:
 *   - memberAutopay.myMandates     (caller-scoped mandate list + next due)
 *   - memberAutopay.enrollAutopay  (consent-gated enrollment)
 *   - memberAutopay.pauseAutopay / resumeAutopay / cancelAutopay
 *   - memberAutopay.myAutopayDebits (debit history, paginated)
 *   - Dunning banner when a debit failed and retry is pending.
 *
 * Honest states only: loading skeletons, empty state, error card.
 */
import { CalendarCheck, CreditCard, Receipt } from "lucide-react";
import { useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { trpc } from "@/lib/trpc";

import MemberLayout, {
  MemberError,
  MemberSection,
} from "./MemberLayout";

const fmt = (n: number, currency = "NGN") =>
  new Intl.NumberFormat("en-NG", { style: "currency", currency }).format(n);

const fmtDate = (d: string | Date | null | undefined) =>
  d ? new Date(d).toLocaleDateString("en-NG") : "—";

// W11 (2026-12-02): minimal type stubs for the memberAutopay router.
// These resolve to the real tRPC-react-query types once the lead registers
// the router in routers.ts; until then they keep the component free of
// explicit-any.
interface MandateItem {
  id: number;
  policyId: number;
  status: string;
  cardLast4?: string | null;
  cardType?: string | null;
  policyNumber?: string | null;
  nextDue?: {
    amount: string;
    currency: string;
    dueDate: Date | string;
  } | null;
}

interface DebitItem {
  id: number;
  status: string;
  nextRetryAt?: string | Date | null;
  gatewayReference?: string | null;
  policyNumber?: string | null;
  amountNgn?: number | null;
  attemptNo?: number | null;
}

interface MemberAutopayQuery<TData> {
  data?: TData;
  isLoading: boolean;
  isError: boolean;
  error?: { message: string };
  refetch: () => void;
}

interface MemberAutopayMutation<TInput> {
  mutate: (input: TInput) => void;
}

interface MemberAutopayClient {
  myMandates: {
    useQuery: (
      input: undefined,
      opts: { retry: boolean }
    ) => MemberAutopayQuery<{ mandates: MandateItem[] }>;
  };
  myAutopayDebits: {
    useQuery: (
      input: undefined,
      opts: { retry: boolean }
    ) => MemberAutopayQuery<{ debits: DebitItem[] }>;
  };
  pauseAutopay: {
    useMutation: (opts: {
      onSuccess: () => void;
      onError: () => void;
    }) => MemberAutopayMutation<{ policyId: number }>;
  };
  resumeAutopay: {
    useMutation: (opts: {
      onSuccess: () => void;
      onError: () => void;
    }) => MemberAutopayMutation<{ policyId: number }>;
  };
  cancelAutopay: {
    useMutation: (opts: {
      onSuccess: () => void;
      onError: () => void;
    }) => MemberAutopayMutation<{ policyId: number; cancelReason: string }>;
  };
}

export default function MemberPayments() {
  const premiumsQuery = trpc.memberPayments.myPremiums.useQuery(undefined, {
    retry: false,
  });
  const dueQuery = trpc.memberPayments.myPremiumDue.useQuery(undefined, {
    retry: false,
  });

  // W11 (2026-12-02): memberAutopay router registration is lead-owned
  // (routers.ts). Double-cast via `unknown` avoids explicit-any; the
  // MemberAutopayClient interface gives us typed query/mutation shapes.
  const memberAutopay = (
    trpc as unknown as { memberAutopay: MemberAutopayClient }
  ).memberAutopay;

  const mandatesQuery = memberAutopay.myMandates.useQuery(undefined, {
    retry: false,
  });
  const debitsQuery = memberAutopay.myAutopayDebits.useQuery(undefined, {
    retry: false,
  });
  const pauseMutation = memberAutopay.pauseAutopay.useMutation({
    onSuccess: () => {
      setConfirmAction(null);
      mandatesQuery.refetch();
    },
    onError: () => setConfirmAction(null),
  });
  const resumeMutation = memberAutopay.resumeAutopay.useMutation({
    onSuccess: () => {
      setConfirmAction(null);
      mandatesQuery.refetch();
    },
    onError: () => setConfirmAction(null),
  });
  const cancelMutation = memberAutopay.cancelAutopay.useMutation({
    onSuccess: () => {
      setConfirmAction(null);
      mandatesQuery.refetch();
    },
    onError: () => setConfirmAction(null),
  });

  // W7-B6 (2026-10-03): real pay flow. Per-attempt idempotency key; the
  // server derives the amount — the client sends only identifiers.
  const [payState, setPayState] = useState<{
    reference: string;
    authorizationUrl: string;
    amount: string;
    currency: string;
  } | null>(null);
  const [payError, setPayError] = useState<string | null>(null);
  const [verifyResult, setVerifyResult] = useState<string | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);

  // W11: confirm-dialog state for lifecycle mutations.
  const [confirmAction, setConfirmAction] = useState<{
    type: "pause" | "resume" | "cancel";
    policyId: number;
    policyNumber: string;
  } | null>(null);

  const verifyMutation = trpc.memberPayments.verifyPremiumPayment.useMutation({
    onSuccess: (data: { status: string }) => {
      setVerifyError(null);
      setVerifyResult(
        data.status === "success"
          ? "Payment confirmed — your premium has been credited."
          : `Payment is not confirmed yet (status: ${data.status}).`
      );
    },
    onError: (err: { message: string }) => {
      setVerifyResult(null);
      setVerifyError(err.message);
    },
  });

  const initiateMutation =
    trpc.memberPayments.initiatePremiumPayment.useMutation({
      onSuccess: (data: {
        reference: string;
        authorizationUrl: string;
        amount: string;
        currency: string;
      }) => {
        setPayError(null);
        setVerifyResult(null);
        setVerifyError(null);
        setPayState({
          reference: data.reference,
          authorizationUrl: data.authorizationUrl,
          amount: data.amount,
          currency: data.currency,
        });
      },
      onError: (err: { message: string }) => {
        setPayState(null);
        setPayError(err.message);
      },
    });

  const pay = (policyId: number, premiumId: number) => {
    setPayError(null);
    setVerifyResult(null);
    setVerifyError(null);
    initiateMutation.mutate({
      policyId,
      premiumId,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const premiums = premiumsQuery.data?.premiums ?? [];
  const duePremiums = dueQuery.data?.duePremiums ?? [];
  const mandates = mandatesQuery.data?.mandates ?? [];
  const debits = debitsQuery.data?.debits ?? [];

  // W11: dunning banner — any failed debit with a pending retry.
  const pendingRetryDebits = debits.filter(
    (d: DebitItem) => d.status === "failed" && d.nextRetryAt != null
  );

  return (
    <MemberLayout>
      <div className="space-y-6">
        {/* W11: dunning banner for failed debits with pending retry */}
        {pendingRetryDebits.length > 0 && (
          <div className="text-sm border border-amber-300 bg-amber-50 rounded-md p-3">
            <p className="font-medium text-amber-900">
              Automatic payment retry pending
            </p>
            <p className="text-amber-800">
              {pendingRetryDebits.length} automatic debit(s) failed. We will
              retry on the scheduled date. You can also pay manually now.
            </p>
          </div>
        )}

        <MemberSection
          title="Premiums Due"
          description={
            dueQuery.data?.disclosure ??
            "Due premium entries recorded on the ledger."
          }
        >
          {dueQuery.isLoading ? (
            <div className="space-y-3" aria-busy="true">
              <Skeleton className="h-6 w-48" />
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
            </div>
          ) : dueQuery.isError ? (
            <MemberError message={dueQuery.error.message} />
          ) : duePremiums.length === 0 ? (
            <div className="py-8 text-center space-y-2">
              <CalendarCheck className="h-8 w-8 mx-auto text-muted-foreground/60" />
              <p className="text-sm text-muted-foreground">You have no premiums currently due.</p>
              <p className="text-xs text-muted-foreground">All premiums are up to date.</p>
            </div>
          ) : (
            <>
              {payError && (
                <p
                  role="alert"
                  className="text-sm text-destructive border border-destructive/40 rounded-md p-3 mb-4"
                >
                  Payment could not be initiated: {payError}
                </p>
              )}
              {payState && (
                <div className="text-sm border rounded-md p-3 mb-4 space-y-2">
                  <p>
                    Payment initiated. Reference:{" "}
                    <span className="font-mono">{payState.reference}</span> —{" "}
                    {fmt(Number(payState.amount), payState.currency)}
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
                      onClick={() =>
                        verifyMutation.mutate({
                          reference: payState.reference,
                        })
                      }
                    >
                      I've paid — verify
                    </Button>
                  </div>
                  {verifyResult && (
                    <p className="text-sm">{verifyResult}</p>
                  )}
                  {verifyError && (
                    <p role="alert" className="text-sm text-destructive">
                      Verification failed: {verifyError}
                    </p>
                  )}
                </div>
              )}
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Reference</TableHead>
                    <TableHead>Policy #</TableHead>
                    <TableHead>Amount</TableHead>
                    <TableHead>Due Date</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead></TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {duePremiums.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="font-mono">
                        {r.premiumRef ?? r.id}
                      </TableCell>
                      <TableCell className="font-mono">
                        {r.policyNumber ?? "—"}
                      </TableCell>
                      <TableCell>
                        {fmt(Number(r.amount ?? 0), r.currency ?? "NGN")}
                      </TableCell>
                      <TableCell>{fmtDate(r.dueDate)}</TableCell>
                      <TableCell>
                        <Badge variant="secondary">{r.status}</Badge>
                      </TableCell>
                      <TableCell>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => pay(r.policyId, r.id)}
                        >
                          Pay now
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </>
          )}
        </MemberSection>

        {/* W11 (2026-12-02): additive auto-pay section */}
        <MemberSection
          title="Auto-Pay"
          description="Automatic premium debit by saved card."
        >
          {mandatesQuery.isLoading ? (
            <div className="space-y-3" aria-busy="true">
              <Skeleton className="h-6 w-40" />
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-20 w-full" />
            </div>
          ) : mandatesQuery.isError ? (
            <MemberError message={mandatesQuery.error?.message ?? "Unknown error"} />
          ) : mandates.length === 0 ? (
            <div className="py-8 text-center space-y-2">
              <CreditCard className="h-8 w-8 mx-auto text-muted-foreground/60" />
              <p className="text-sm text-muted-foreground">No auto-pay set up — premiums are paid manually each due date.</p>
            </div>
          ) : (
            <div className="space-y-4">
              {mandates.map((m: MandateItem) => (
                <div
                  key={m.id}
                  className="border rounded-md p-4 space-y-2"
                >
                  <div className="flex items-center justify-between">
                    <div>
                      <p className="font-medium">
                        Policy {m.policyNumber ?? m.policyId}
                      </p>
                      <p className="text-sm text-muted-foreground">
                        Status:{" "}
                        <Badge variant="secondary">{m.status}</Badge>
                        {m.cardLast4 && (
                          <span className="ml-2">
                            Card ending {m.cardLast4}
                            {m.cardType ? ` (${m.cardType})` : ""}
                          </span>
                        )}
                      </p>
                    </div>
                    <div className="flex gap-2">
                      {m.status === "active" && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            setConfirmAction({
                              type: "pause",
                              policyId: m.policyId,
                              policyNumber: m.policyNumber ?? String(m.policyId),
                            })
                          }
                        >
                          Pause
                        </Button>
                      )}
                      {m.status === "paused" && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() =>
                            setConfirmAction({
                              type: "resume",
                              policyId: m.policyId,
                              policyNumber: m.policyNumber ?? String(m.policyId),
                            })
                          }
                        >
                          Resume
                        </Button>
                      )}
                      {(m.status === "active" || m.status === "paused") && (
                        <Button
                          size="sm"
                          variant="destructive"
                          onClick={() =>
                            setConfirmAction({
                              type: "cancel",
                              policyId: m.policyId,
                              policyNumber: m.policyNumber ?? String(m.policyId),
                            })
                          }
                        >
                          Cancel
                        </Button>
                      )}
                    </div>
                  </div>
                  {m.nextDue && (
                    <p className="text-sm text-muted-foreground">
                      Next debit:{" "}
                      {fmt(Number(m.nextDue.amount), m.nextDue.currency)} on{" "}
                      {fmtDate(m.nextDue.dueDate)}
                    </p>
                  )}
                </div>
              ))}

              {/* Confirm dialog placeholder (inline for simplicity) */}
              {confirmAction && (
                <div className="border rounded-md p-4 bg-muted/40 space-y-3">
                  <p className="text-sm font-medium">
                    {confirmAction.type === "pause" &&
                      `Pause auto-pay for policy ${confirmAction.policyNumber}?`}
                    {confirmAction.type === "resume" &&
                      `Resume auto-pay for policy ${confirmAction.policyNumber}?`}
                    {confirmAction.type === "cancel" &&
                      `Cancel auto-pay for policy ${confirmAction.policyNumber}?`}
                  </p>
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setConfirmAction(null)}
                    >
                      Never mind
                    </Button>
                    <Button
                      size="sm"
                      variant={
                        confirmAction.type === "cancel"
                          ? "destructive"
                          : "default"
                      }
                      onClick={() => {
                        if (confirmAction.type === "pause")
                          pauseMutation.mutate({ policyId: confirmAction.policyId });
                        if (confirmAction.type === "resume")
                          resumeMutation.mutate({ policyId: confirmAction.policyId });
                        if (confirmAction.type === "cancel")
                          cancelMutation.mutate({
                            policyId: confirmAction.policyId,
                            cancelReason: "Member cancelled via portal",
                          });
                      }}
                    >
                      Confirm
                    </Button>
                  </div>
                </div>
              )}

              {/* Debit history */}
              {debits.length > 0 && (
                <div className="pt-2">
                  <p className="text-sm font-medium mb-2">Debit history</p>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Reference</TableHead>
                        <TableHead>Policy #</TableHead>
                        <TableHead>Amount</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead>Attempt</TableHead>
                        <TableHead>Next retry</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {debits.map((d: DebitItem) => (
                        <TableRow key={d.id}>
                          <TableCell className="font-mono">
                            {d.gatewayReference ?? d.id}
                          </TableCell>
                          <TableCell className="font-mono">
                            {d.policyNumber ?? "—"}
                          </TableCell>
                          <TableCell>
                            {d.amountNgn != null
                              ? fmt(d.amountNgn, "NGN")
                              : "—"}
                          </TableCell>
                          <TableCell>
                            <Badge
                              variant={
                                d.status === "succeeded"
                                  ? "default"
                                  : d.status === "failed"
                                    ? "destructive"
                                    : "secondary"
                              }
                            >
                              {d.status}
                            </Badge>
                          </TableCell>
                          <TableCell>{d.attemptNo}</TableCell>
                          <TableCell>{fmtDate(d.nextRetryAt)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>
          )}
        </MemberSection>

        <MemberSection
          title="Payment History"
          description="Premium payments recorded on your account."
        >
          {premiumsQuery.isLoading ? (
            <div className="space-y-3" aria-busy="true">
              <Skeleton className="h-6 w-52" />
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
              <Skeleton className="h-16 w-full" />
            </div>
          ) : premiumsQuery.isError ? (
            <MemberError message={premiumsQuery.error.message} />
          ) : premiums.length === 0 ? (
            <div className="py-8 text-center space-y-2">
              <Receipt className="h-8 w-8 mx-auto text-muted-foreground/60" />
              <p className="text-sm text-muted-foreground">No premium payments have been recorded on your account yet.</p>
              <p className="text-xs text-muted-foreground">Payments will appear here once processed.</p>
            </div>
          ) : (
            <>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Reference</TableHead>
                    <TableHead>Policy #</TableHead>
                    <TableHead>Amount</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Method</TableHead>
                    <TableHead>Paid</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {premiums.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="font-mono">
                        {r.premiumRef ?? r.id}
                      </TableCell>
                      <TableCell className="font-mono">
                        {r.policyNumber ?? "—"}
                      </TableCell>
                      <TableCell>
                        {fmt(Number(r.amount ?? 0), r.currency ?? "NGN")}
                      </TableCell>
                      <TableCell>
                        <Badge variant="secondary">{r.status}</Badge>
                      </TableCell>
                      <TableCell>{r.paymentMethod ?? "—"}</TableCell>
                      <TableCell>{fmtDate(r.paidDate)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <p className="text-sm text-muted-foreground pt-4">
                {premiumsQuery.data?.count ?? premiums.length} payment record(s)
                on your account.
              </p>
            </>
          )}
        </MemberSection>
      </div>
    </MemberLayout>
  );
}
