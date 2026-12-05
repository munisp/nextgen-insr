/**
 * Customer360DeepProfilePage.tsx — 2026-12-05 (W48): admin deep customer 360
 * wired to customer360.deepProfile (W47). Every section aggregates REAL
 * tables; viewing is audit-logged server-side.
 */
import { useState } from "react";

import { trpc } from "@/lib/trpc";

function naira(v: string | number): string {
  const n = Number(v);
  if (!Number.isFinite(n)) return "not recorded";
  return `₦${Math.round(n).toLocaleString("en-NG")}`;
}

export default function Customer360DeepProfilePage() {
  const [customerId, setCustomerId] = useState<number | null>(null);
  const [input, setInput] = useState("");
  const { data, isLoading, error } = trpc.customer360.deepProfile.useQuery(
    { customerId: customerId ?? 0 },
    { enabled: customerId != null, retry: false }
  );

  return (
    <div className="p-6 space-y-6 max-w-5xl mx-auto">
      <h1 className="text-2xl font-bold">Customer 360 — Deep Profile</h1>
      <div className="flex gap-2">
        <input
          className="border rounded px-3 py-2 flex-1"
          placeholder="Enter customer ID"
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
        <button
          className="border rounded px-4 py-2 bg-black text-white"
          onClick={() => setCustomerId(Number(input) || null)}
        >
          Load
        </button>
      </div>
      {isLoading && <p className="text-center">Loading profile...</p>}
      {error && (
        <p className="text-center text-red-600">{error.message ?? "Customer not found."}</p>
      )}
      {data && (
        <div className="space-y-4">
          <div className="border rounded p-4">
            <h2 className="font-semibold mb-2">Identity</h2>
            <p className="text-sm">
              {data.identity.firstName} {data.identity.lastName} — {data.identity.email ?? "—"} —{" "}
              {data.identity.phone ?? "—"}
            </p>
            <p className="text-xs text-muted-foreground">
              status: {data.identity.status} · kycLevel: {data.identity.kycLevel} · customer #{data.identity.id}
            </p>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div className="border rounded p-4">
              <p className="text-sm text-muted-foreground">Policies</p>
              <p className="text-2xl font-bold">{data.policies.total}</p>
              <p className="text-xs">active: {data.policies.active}</p>
            </div>
            <div className="border rounded p-4">
              <p className="text-sm text-muted-foreground">Claims</p>
              <p className="text-2xl font-bold">
                {data.claims.byStatus.reduce((n, s) => n + s.count, 0)}
              </p>
            </div>
            <div className="border rounded p-4">
              <p className="text-sm text-muted-foreground">Payouts (processed)</p>
              <p className="text-2xl font-bold">{naira(data.money.claimPayoutsProcessedNaira)}</p>
            </div>
            <div className="border rounded p-4">
              <p className="text-sm text-muted-foreground">Overdue premiums</p>
              <p className="text-2xl font-bold">{data.money.overduePremiumCount}</p>
            </div>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="border rounded p-4">
              <h2 className="font-semibold mb-2">KYC sessions</h2>
              {data.kyc.byStatus.length === 0 ? (
                <p className="text-sm text-muted-foreground">None.</p>
              ) : (
                <ul className="text-sm space-y-1">
                  {data.kyc.byStatus.map((s) => (
                    <li key={s.status}>
                      {s.status}: {s.count}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="border rounded p-4">
              <h2 className="font-semibold mb-2">Claims by status</h2>
              {data.claims.byStatus.length === 0 ? (
                <p className="text-sm text-muted-foreground">None.</p>
              ) : (
                <ul className="text-sm space-y-1">
                  {data.claims.byStatus.map((s) => (
                    <li key={s.status}>
                      {s.status}: {s.count}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
          {data.policies.items.length > 0 && (
            <div className="border rounded p-4">
              <h2 className="font-semibold mb-2">Recent policies</h2>
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-muted-foreground">
                    <th>Policy</th>
                    <th>Product</th>
                    <th>Status</th>
                    <th>Sum insured</th>
                  </tr>
                </thead>
                <tbody>
                  {data.policies.items.map((p) => (
                    <tr key={p.id} className="border-t">
                      <td>{p.policyNumber}</td>
                      <td>{"productName" in p ? String((p as { productName?: string | null }).productName ?? "—") : "—"}</td>
                      <td>{p.status}</td>
                      <td>{naira(p.sumInsured)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="border rounded p-4">
            <h2 className="font-semibold mb-2">Engagement</h2>
            <p className="text-sm">
              Support tickets: {data.engagement.ticketCount} · Disputes: {data.engagement.disputeCount} ·
              Beneficiaries: {data.beneficiaries.count}
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
