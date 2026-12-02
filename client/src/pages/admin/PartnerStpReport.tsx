/**
 * PartnerStpReport.tsx — §13 Clause-14 Admin Partner STP Report (2026-12-02 W14)
 */
import { useState } from "react";
import { trpc } from "@/_core/trpc";

export default function PartnerStpReport() {
  const [partnerId, setPartnerId] = useState(1);
  const [yearMonth, setYearMonth] = useState("2026-11");
  const { data: report } = trpc.partnerStp.getMonthlyReport.useQuery({ partnerId, yearMonth });
  const { data: audit } = trpc.partnerStp.getCaptureFailureAudit.useQuery({ partnerId, yearMonth });
  const { data: ladder } = trpc.partnerStp.getPartnerLadder.useQuery({ partnerId });

  return (
    <div className="min-h-screen p-6" style={{ background: "var(--page-bg, #f8fafc)" }}>
      <div className="max-w-5xl mx-auto">
        <h1 className="text-xl font-bold mb-6" style={{ color: "var(--text-primary, #0f172a)" }}>Partner STP Report</h1>
        {ladder && (
          <div className="rounded-lg p-5 mb-6" style={{ background: "var(--card-bg, #ffffff)", border: "1px solid var(--card-border, #e2e8f0)" }}>
            <h2 className="text-sm font-semibold mb-3" style={{ color: "var(--text-secondary, #334155)" }}>Consequence Ladder — Partner {ladder.partnerId}</h2>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-sm">
              <div><span className="block text-xs" style={{ color: "#94a3b8" }}>2-Month Avg STP</span><span className="font-medium">{ladder.stpRate2mAvg !== null ? `${ladder.stpRate2mAvg}%` : "—"}</span></div>
              <div><span className="block text-xs" style={{ color: "#94a3b8" }}>Commission Adjustment</span><span className={`font-medium ${ladder.commissionAdjustment !== "none" ? "text-amber-600" : ""}`}>{ladder.commissionAdjustment}</span></div>
              <div><span className="block text-xs" style={{ color: "#94a3b8" }}>Binding Status</span><span className={`font-medium ${ladder.bindingSuspended ? "text-red-600" : "text-green-600"}`}>{ladder.bindingSuspended ? "SUSPENDED" : "Active"}</span></div>
            </div>
          </div>
        )}
        {report?.available && (
          <div className="rounded-lg p-5 mb-6" style={{ background: "var(--card-bg, #ffffff)", border: "1px solid var(--card-border, #e2e8f0)" }}>
            <h2 className="text-sm font-semibold mb-4" style={{ color: "var(--text-secondary, #334155)" }}>Monthly STP — {report.yearMonth}</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="rounded p-3" style={{ background: "#f8fafc" }}><span className="block text-xs" style={{ color: "#94a3b8" }}>STP Rate</span><span className="text-xl font-bold">{report.stpRatePct}%</span></div>
              <div className="rounded p-3" style={{ background: "#f8fafc" }}><span className="block text-xs" style={{ color: "#94a3b8" }}>Claims Decided</span><span className="text-xl font-bold">{report.claimsDecided}</span></div>
              <div className="rounded p-3" style={{ background: "#f8fafc" }}><span className="block text-xs" style={{ color: "#94a3b8" }}>Paid Without Human Touch</span><span className="text-xl font-bold">{report.claimsPaidWithoutHumanTouch}</span></div>
              <div className="rounded p-3" style={{ background: "#f8fafc" }}><span className="block text-xs" style={{ color: "#94a3b8" }}>Capture Failures</span><span className="text-xl font-bold">{report.captureFailures}</span></div>
            </div>
          </div>
        )}
        {audit && (
          <div className="rounded-lg p-5" style={{ background: "var(--card-bg, #ffffff)", border: "1px solid var(--card-border, #e2e8f0)" }}>
            <h2 className="text-sm font-semibold mb-4" style={{ color: "var(--text-secondary, #334155)" }}>Capture-Failure Audit — {audit.yearMonth} ({audit.sampleSize} policies sampled)</h2>
            <div className="flex items-center gap-4 mb-4">
              <div className="rounded p-3" style={{ background: "#f8fafc" }}><span className="block text-xs" style={{ color: "#94a3b8" }}>Accuracy</span><span className="text-xl font-bold">{audit.accuracyPct}%</span></div>
              <div className="rounded p-3" style={{ background: "#f8fafc" }}><span className="block text-xs" style={{ color: "#94a3b8" }}>Complete</span><span className="text-xl font-bold">{audit.captureCompleteCount}</span></div>
            </div>
            <p className="text-xs mb-3" style={{ color: "#94a3b8" }}>50 random policies per month reviewed for capture completeness.</p>
          </div>
        )}
      </div>
    </div>
  );
}
