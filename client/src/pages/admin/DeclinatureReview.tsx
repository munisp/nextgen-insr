/**
 * DeclinatureReview.tsx — §12 Admin Declinature Review Board (2026-12-02 W14)
 */
import { useState } from "react";
import { trpc } from "@/_core/trpc";

export default function DeclinatureReview() {
  const [yearMonth, setYearMonth] = useState("2026-11");
  const { data: queue } = trpc.declinature.getReviewBoardQueue.useQuery();
  const { data: metrics } = trpc.declinature.getMetrics.useQuery({ yearMonth });
  const { data: reconciliation } = trpc.declinature.getReconciliation.useQuery({ yearMonth });

  return (
    <div className="min-h-screen p-6" style={{ background: "var(--page-bg, #f8fafc)" }}>
      <div className="max-w-6xl mx-auto">
        <h1 className="text-xl font-bold mb-6" style={{ color: "var(--text-primary, #0f172a)" }}>Declinature Review Board</h1>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-8">
          <div className="rounded-lg p-5" style={{ background: "var(--card-bg, #ffffff)", border: "1px solid var(--card-border, #e2e8f0)" }}>
            <h2 className="text-sm font-semibold mb-4" style={{ color: "var(--text-secondary, #334155)" }}>D7 + E-Share Gaming Test — {yearMonth}</h2>
            <div className="flex items-end gap-2 mb-2">
              <span className="text-3xl font-bold" style={{ color: "var(--text-primary, #0f172a)" }}>{metrics?.d7ValidClaimsPaidRate !== null && metrics?.d7ValidClaimsPaidRate !== undefined ? `${metrics.d7ValidClaimsPaidRate}%` : "—"}</span>
              <span className="text-sm mb-1" style={{ color: "#64748b" }}>D7 valid-claims-paid rate</span>
            </div>
            <div className="flex items-end gap-2 mb-4">
              <span className="text-2xl font-bold" style={{ color: "#64748b" }}>{metrics?.eSharePercentage !== null && metrics?.eSharePercentage !== undefined ? `${metrics.eSharePercentage}%` : "—"}</span>
              <span className="text-sm mb-1" style={{ color: "#64748b" }}>E-share (process / customer-driven)</span>
            </div>
            <p className="text-xs" style={{ color: "#94a3b8" }}>{metrics?.gamingTest?.interpretation}</p>
          </div>
          <div className="rounded-lg p-5" style={{ background: "var(--card-bg, #ffffff)", border: "1px solid var(--card-border, #e2e8f0)" }}>
            <h2 className="text-sm font-semibold mb-4" style={{ color: "var(--text-secondary, #334155)" }}>Monthly Reconciliation — {yearMonth}</h2>
            <div className="space-y-2 text-sm">
              <div className="flex justify-between"><span style={{ color: "#64748b" }}>Total decisions</span><span className="font-medium">{reconciliation?.totalDecisions ?? "—"}</span></div>
              <div className="flex justify-between"><span style={{ color: "#64748b" }}>Coded total</span><span className="font-medium">{reconciliation?.codedTotal ?? "—"}</span></div>
              <div className="flex justify-between"><span style={{ color: "#64748b" }}>Uncoded bucket</span><span className={`font-medium ${reconciliation?.uncodedCount && reconciliation.uncodedCount > 0 ? "text-red-600" : ""}`}>{reconciliation?.uncodedCount ?? "—"}</span></div>
              {reconciliation?.controlFailure && <div className="rounded p-2 mt-2 text-xs" style={{ background: "#fef2f2", color: "#991b1b", border: "1px solid #fecaca" }}>Control failure: uncoded claims exist. This is not a rounding error.</div>}
            </div>
          </div>
        </div>
        <div className="rounded-lg p-5" style={{ background: "var(--card-bg, #ffffff)", border: "1px solid var(--card-border, #e2e8f0)" }}>
          <h2 className="text-sm font-semibold mb-4" style={{ color: "var(--text-secondary, #334155)" }}>Review Queue ({queue?.totalInQueue ?? 0} items)</h2>
          {queue && queue.fraudReviewQueue.length > 0 && (
            <div className="mb-6">
              <h3 className="text-xs font-semibold uppercase tracking-wide mb-2" style={{ color: "#ef4444" }}>Fraud-coded (F) — every item reviewed</h3>
              <div className="space-y-2">{queue.fraudReviewQueue.map(item => <QueueRow key={item.claimId} item={item} />)}</div>
            </div>
          )}
          {queue && queue.coverageDocSample.length > 0 && (
            <div>
              <h3 className="text-xs font-semibold uppercase tracking-wide mb-2" style={{ color: "#f59e0b" }}>Coverage / Documentation (C/D) — 10% sample</h3>
              <div className="space-y-2">{queue.coverageDocSample.map(item => <QueueRow key={item.claimId} item={item} />)}</div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function QueueRow({ item }: { item: { claimId: number; primaryCode: string; amountKobo: number; codedBy: number; secondCoder: number | null; createdAt: Date } }) {
  return (
    <div className="flex items-center justify-between rounded p-3 text-sm" style={{ background: "#f8fafc", border: "1px solid #e2e8f0" }}>
      <div className="flex items-center gap-4">
        <span className="font-medium">Claim #{item.claimId}</span>
        <span className="px-2 py-0.5 rounded text-xs font-medium" style={{ background: "#e2e8f0", color: "#334155" }}>{item.primaryCode}</span>
        <span style={{ color: "#64748b" }}>₦{(item.amountKobo / 100).toLocaleString()}</span>
      </div>
      <div className="text-xs" style={{ color: "#94a3b8" }}>Coded by {item.codedBy}{item.secondCoder ? ` · Second coder ${item.secondCoder}` : " · Awaiting second coder"}</div>
    </div>
  );
}
