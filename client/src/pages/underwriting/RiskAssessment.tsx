/**
 * underwriting/RiskAssessment.tsx — /risk-assessment?applicationId=<id>
 * (2026-12-01, W8-C item 1, audit gap #4). Referral detail + decision panel
 * over the REAL W5-C surfaces:
 *   underwritingReferrals.getById — application, product, decision history,
 *     active guideline pack, cession queue, SLA due.
 *   underwritingReferrals.decide — approve / decline / info_requested with
 *     mandatory substantive reason (≥10 chars, server-enforced); approvals
 *     enforce authority matrix + maker-checker server-side — the UI merely
 *     relays the server's PRECONDITION_FAILED/CONFLICT verbatim.
 * Honest states: no id → guidance; loading skeleton; error verbatim
 * (incl. FORBIDDEN for non-underwriters); after decision → history updates
 * and the panel closes (terminal decisions never regress — CONFLICT shown).
 * a11y (W8-C item 5): every decision control is a labelled, keyboard-
 * operable button; the reason textarea has an associated <label>; the
 * outcome is announced via role="status".
 */
import { useState } from "react";
import { useSearch } from "wouter";
import { trpc } from "@/lib/trpc";
import DashboardLayout from "@/components/DashboardLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

type Decision = "approved" | "declined" | "info_requested";

const fmtMoney = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? `₦${n.toLocaleString()}` : "—";
};

export default function RiskAssessment() {
  const search = useSearch();
  const applicationId = Number(
    new URLSearchParams(search).get("applicationId")
  );

  const [decision, setDecision] = useState<Decision>("approved");
  const [reason, setReason] = useState("");
  const [finalPremium, setFinalPremium] = useState("");
  const [loadingPct, setLoadingPct] = useState("");
  const [outcome, setOutcome] = useState<string | null>(null);

  const detail = trpc.underwritingReferrals.getById.useQuery(
    { applicationId },
    { retry: false, enabled: Number.isInteger(applicationId) && applicationId > 0 }
  );

  const decideMutation = trpc.underwritingReferrals.decide.useMutation({
    onSuccess: async () => {
      setOutcome(`Decision recorded (${decision}).`);
      setReason("");
      await detail.refetch();
    },
    onError: err => setOutcome(err.message),
  });

  if (!Number.isInteger(applicationId) || applicationId <= 0) {
    return (
      <DashboardLayout>
        <div className="p-6">
          <p className="text-sm text-muted-foreground">
            No referral selected — pick one from the{" "}
            <a href="/underwriting-queue" className="underline">
              underwriting queue
            </a>
            .
          </p>
        </div>
      </DashboardLayout>
    );
  }

  const app = detail.data?.application;
  const decidable =
    app != null &&
    ["referred", "pending", "info_requested"].includes(app.status);
  const premiumNum = Number(finalPremium);
  const loadingNum = Number(loadingPct);

  const submit = () => {
    setOutcome(null);
    decideMutation.mutate({
      applicationId,
      decision,
      reason,
      ...(decision === "approved" && Number.isFinite(premiumNum) && premiumNum > 0
        ? { finalPremium: premiumNum }
        : {}),
      ...(decision === "approved" && Number.isFinite(loadingNum) && loadingNum >= 0
        ? { loadingPct: loadingNum }
        : {}),
    });
  };

  return (
    <DashboardLayout>
      <div className="p-6 space-y-6">
        <div>
          <h1 className="text-2xl font-bold">Risk Assessment</h1>
          <p className="text-muted-foreground">
            Referral detail and underwriting decision
          </p>
        </div>

        {detail.isLoading ? (
          <div className="space-y-2" aria-busy="true" aria-label="Loading referral">
            {[0, 1, 2].map(i => (
              <div key={i} className="h-16 rounded bg-muted animate-pulse" />
            ))}
          </div>
        ) : detail.error ? (
          <p role="alert" className="text-sm text-destructive">
            {detail.error.message}
          </p>
        ) : app ? (
          <>
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  {app.applicationRef}
                  <Badge variant="outline">{app.status}</Badge>
                  {app.riskCategory && (
                    <Badge variant="secondary">risk: {app.riskCategory}</Badge>
                  )}
                </CardTitle>
              </CardHeader>
              <CardContent className="text-sm space-y-1">
                <p>
                  Product: {detail.data?.product?.name ?? "—"} (
                  {detail.data?.product?.coverageType ?? "—"})
                </p>
                <p>Sum insured: {fmtMoney(app.sumInsured)}</p>
                <p>
                  Submitted:{" "}
                  {app.createdAt
                    ? new Date(app.createdAt).toLocaleString("en-NG")
                    : "—"}
                  {" · "}SLA due:{" "}
                  {detail.data?.slaDueAt
                    ? new Date(detail.data.slaDueAt).toLocaleString("en-NG")
                    : "—"}
                </p>
                {app.underwriterNotes && (
                  <p className="text-muted-foreground">
                    Notes: {app.underwriterNotes}
                  </p>
                )}
              </CardContent>
            </Card>

            {detail.data?.guidelinePack && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">
                    Active guideline pack
                  </CardTitle>
                </CardHeader>
                <CardContent className="text-sm">
                  <p>
                    {detail.data.guidelinePack.coverageType} guidelines, v
                    {detail.data.guidelinePack.version}
                  </p>
                </CardContent>
              </Card>
            )}

            {(detail.data?.cessions?.length ?? 0) > 0 && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Cessions</CardTitle>
                </CardHeader>
                <CardContent className="text-sm space-y-1">
                  {detail.data!.cessions.map(c => (
                    <p key={c.id}>
                      {fmtMoney(c.cessionAmount)} — {c.status}
                      {c.treatyId != null ? ` (treaty #${c.treatyId})` : ""}
                    </p>
                  ))}
                </CardContent>
              </Card>
            )}

            <Card>
              <CardHeader>
                <CardTitle className="text-base">Decision history</CardTitle>
              </CardHeader>
              <CardContent className="text-sm space-y-1">
                {(detail.data?.decisions?.length ?? 0) === 0 ? (
                  <p className="text-muted-foreground">
                    No decisions recorded yet.
                  </p>
                ) : (
                  detail.data!.decisions.map(d => (
                    <p key={d.id}>
                      <Badge variant="outline" className="mr-2">
                        {d.decision}
                      </Badge>
                      {d.reason} —{" "}
                      {d.createdAt
                        ? new Date(d.createdAt).toLocaleString("en-NG")
                        : ""}
                    </p>
                  ))
                )}
              </CardContent>
            </Card>

            {decidable ? (
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Record decision</CardTitle>
                </CardHeader>
                <CardContent className="space-y-3">
                  <fieldset>
                    <legend className="text-sm font-medium mb-1">
                      Decision
                    </legend>
                    <div
                      role="radiogroup"
                      aria-label="Underwriting decision"
                      className="flex gap-2"
                    >
                      {(
                        [
                          ["approved", "Approve"],
                          ["declined", "Decline"],
                          ["info_requested", "Request info"],
                        ] as const
                      ).map(([value, label]) => (
                        <Button
                          key={value}
                          type="button"
                          variant={decision === value ? "default" : "outline"}
                          aria-pressed={decision === value}
                          onClick={() => setDecision(value)}
                        >
                          {label}
                        </Button>
                      ))}
                    </div>
                  </fieldset>

                  {decision === "approved" && (
                    <div className="flex flex-wrap gap-3">
                      <div className="space-y-1">
                        <label
                          htmlFor="uw-final-premium"
                          className="text-sm font-medium"
                        >
                          Final premium (₦, optional)
                        </label>
                        <input
                          id="uw-final-premium"
                          inputMode="decimal"
                          className="flex h-9 w-40 rounded-md border border-input bg-background px-3 py-1 text-sm"
                          value={finalPremium}
                          onChange={e => setFinalPremium(e.target.value)}
                        />
                      </div>
                      <div className="space-y-1">
                        <label
                          htmlFor="uw-loading-pct"
                          className="text-sm font-medium"
                        >
                          Loading % (optional)
                        </label>
                        <input
                          id="uw-loading-pct"
                          inputMode="decimal"
                          className="flex h-9 w-32 rounded-md border border-input bg-background px-3 py-1 text-sm"
                          value={loadingPct}
                          onChange={e => setLoadingPct(e.target.value)}
                        />
                      </div>
                    </div>
                  )}

                  <div className="space-y-1">
                    <label htmlFor="uw-decision-reason" className="text-sm font-medium">
                      Reason (required, min 10 characters)
                    </label>
                    <Textarea
                      id="uw-decision-reason"
                      value={reason}
                      onChange={e => setReason(e.target.value)}
                      rows={3}
                      aria-describedby="uw-decision-reason-hint"
                    />
                    <p id="uw-decision-reason-hint" className="text-xs text-muted-foreground">
                      Every underwriting decision needs a substantive,
                      auditable reason.
                    </p>
                  </div>

                  <Button
                    onClick={submit}
                    disabled={decideMutation.isPending || reason.trim().length < 10}
                  >
                    {decideMutation.isPending ? "Recording…" : "Submit decision"}
                  </Button>
                  <p role="status" className="text-sm">
                    {outcome}
                  </p>
                </CardContent>
              </Card>
            ) : (
              <p className="text-sm text-muted-foreground">
                This application is already '{app.status}' — terminal
                decisions never regress.
              </p>
            )}
          </>
        ) : null}
      </div>
    </DashboardLayout>
  );
}
