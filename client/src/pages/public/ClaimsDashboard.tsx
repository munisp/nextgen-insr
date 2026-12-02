/**
 * ClaimsDashboard.tsx — §07 Public Claims Dashboard Page (2026-12-02 W14)
 *
 * Public, no auth required. Low-bandwidth friendly, light-theme safe.
 */
import { useState } from "react";
import { trpc } from "@/_core/trpc";

export default function PublicClaimsDashboard() {
  const [showMethodology, setShowMethodology] = useState(false);
  const { data, isLoading } = trpc.publicDashboard.getLatest.useQuery();
  const { data: methodology } = trpc.publicDashboard.getMethodology.useQuery();
  const metrics = data?.metrics;

  return (
    <div className="min-h-screen" style={{ background: "#f8fafc", color: "#1e293b" }}>
      <header className="px-6 py-8" style={{ background: "#ffffff", borderBottom: "1px solid #e2e8f0" }}>
        <div className="max-w-5xl mx-auto">
          <h1 className="text-2xl font-bold" style={{ color: "#0f172a" }}>A&G Insurance — Claims Performance</h1>
          <p className="mt-2 text-sm" style={{ color: "#64748b" }}>Published weekly from our claims ledger. No manual edits. Bad months are published.</p>
          {data?.weekEnding && <p className="mt-1 text-xs" style={{ color: "#94a3b8" }}>Week ending {data.weekEnding} · Methodology {data.methodologyVersion}</p>}
        </div>
      </header>
      <main className="max-w-5xl mx-auto px-6 py-8">
        {isLoading && (
          <div className="text-center py-12">
            <div className="inline-block w-8 h-8 border-2 border-slate-300 border-t-slate-600 rounded-full animate-spin" />
            <p className="mt-3 text-sm" style={{ color: "#64748b" }}>Loading latest figures…</p>
          </div>
        )}
        {!isLoading && !data?.publishable && (
          <div className="rounded-lg p-6 text-center" style={{ background: "#fef3c7", border: "1px solid #fde68a" }}>
            <p className="font-medium" style={{ color: "#92400e" }}>Figures not yet available</p>
            <p className="mt-1 text-sm" style={{ color: "#a16207" }}>{data?.reason}</p>
          </div>
        )}
        {metrics && (
          <>
            {metrics.sampleSizeFlag && (
              <div className="rounded-lg p-4 mb-6 text-sm" style={{ background: "#eff6ff", border: "1px solid #bfdbfe", color: "#1e40af" }}>{metrics.indicativeLabel}</div>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              <MetricCard label="Claims Received" value={metrics.d1ClaimsReceived} subtitle="D1 — notified this week" />
              <MetricCard label="Claims Paid (Count)" value={metrics.d2ClaimsPaidCount} subtitle="D2 — settled this week" />
              <MetricCard label="Claims Paid (Value)" value={`₦${(metrics.d3ClaimsPaidValueKobo / 100).toLocaleString()}`} subtitle="D3 — exact kobo" />
              <MetricCard label="Median Days to Payment" value={metrics.d4MedianDaysToPayment} subtitle="D4 — notification to settlement" />
              <MetricCard label="% Inside 48h Promise" value={metrics.d5PctInsidePromise !== null ? `${metrics.d5PctInsidePromise}%` : "—"} subtitle={metrics.sampleSizeFlag ? "Suppressed — sample too small" : "D5 — our public promise"} />
              <MetricCard label="Open Claims > 30 Days" value={metrics.d6OpenClaimsOver30d} subtitle="D6 — overdue at week end" />
            </div>
          </>
        )}
        <section className="mt-10">
          <button onClick={() => setShowMethodology(v => !v)} className="text-sm font-medium underline underline-offset-2" style={{ color: "#334155" }}>{showMethodology ? "Hide methodology" : "Show methodology definitions"}</button>
          {showMethodology && methodology && (
            <div className="mt-4 rounded-lg p-6" style={{ background: "#ffffff", border: "1px solid #e2e8f0" }}>
              <h2 className="text-lg font-semibold mb-4" style={{ color: "#0f172a" }}>Methodology (Version {methodology.version})</h2>
              <dl className="space-y-4">
                {methodology.definitions.map((def, i) => (
                  <div key={i}><dt className="font-medium text-sm" style={{ color: "#334155" }}>{def.metric}</dt><dd className="text-sm mt-1" style={{ color: "#475569" }}>{def.definition}</dd></div>
                ))}
              </dl>
              <h3 className="text-sm font-semibold mt-6 mb-2" style={{ color: "#334155" }}>Publication Rules</h3>
              <ul className="list-disc pl-5 space-y-1 text-sm" style={{ color: "#475569" }}>
                {methodology.publicationRules.map((rule, i) => <li key={i}>{rule}</li>)}
              </ul>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}

function MetricCard({ label, value, subtitle }: { label: string; value: string | number; subtitle: string }) {
  return (
    <div className="rounded-lg p-5" style={{ background: "#ffffff", border: "1px solid #e2e8f0" }}>
      <p className="text-xs font-medium uppercase tracking-wide" style={{ color: "#94a3b8" }}>{label}</p>
      <p className="text-2xl font-bold mt-1" style={{ color: "#0f172a" }}>{value}</p>
      <p className="text-xs mt-1" style={{ color: "#64748b" }}>{subtitle}</p>
    </div>
  );
}
