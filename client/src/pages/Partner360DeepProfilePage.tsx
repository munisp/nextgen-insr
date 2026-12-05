/**
 * Partner360DeepProfilePage.tsx — 2026-12-05 (W48): admin deep partner 360
 * wired to partner360.deepProfile (W47). Aggregates organization, vetting,
 * documents, capabilities, clinical ops, mandates, bordereaux — all real
 * tables. Viewing is audit-logged server-side.
 */
import { useState } from "react";

import { trpc } from "@/lib/trpc";

export default function Partner360DeepProfilePage() {
  const [partnerId, setPartnerId] = useState<number | null>(null);
  const [input, setInput] = useState("");
  const { data, isLoading, error } = trpc.partner360.deepProfile.useQuery(
    { partnerId: partnerId ?? 0 },
    { enabled: partnerId != null, retry: false }
  );

  return (
    <div className="p-6 space-y-6 max-w-5xl mx-auto">
      <h1 className="text-2xl font-bold">Partner 360 — Deep Profile</h1>
      <div className="flex gap-2">
        <input
          className="border rounded px-3 py-2 flex-1"
          placeholder="Enter partner ID"
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
        <button
          className="border rounded px-4 py-2 bg-black text-white"
          onClick={() => setPartnerId(Number(input) || null)}
        >
          Load
        </button>
      </div>
      {isLoading && <p className="text-center">Loading profile...</p>}
      {error && (
        <p className="text-center text-red-600">{error.message ?? "Partner not found."}</p>
      )}
      {data && (
        <div className="space-y-4">
          <div className="border rounded p-4">
            <h2 className="font-semibold mb-2">Organization</h2>
            <p className="text-sm font-medium">{data.organization.legalName}</p>
            <p className="text-xs text-muted-foreground">
              type: {data.organization.type} · status: {data.organization.status} · RC:{" "}
              {data.organization.rcNumber ?? "—"} · license: {data.organization.licenseNumber ?? "—"} (
              {data.organization.licenseAuthority ?? "—"})
            </p>
            <p className="text-xs text-muted-foreground">
              {data.organization.state ?? "—"} · {data.organization.lga ?? "—"}
            </p>
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div className="border rounded p-4">
              <p className="text-sm text-muted-foreground">Documents</p>
              <p className="text-2xl font-bold">{data.documents.total}</p>
              <p className="text-xs">verified: {data.documents.verified}</p>
            </div>
            <div className="border rounded p-4">
              <p className="text-sm text-muted-foreground">Capabilities</p>
              <p className="text-2xl font-bold">{data.capabilities.active}</p>
            </div>
            <div className="border rounded p-4">
              <p className="text-sm text-muted-foreground">Lab orders</p>
              <p className="text-2xl font-bold">{data.clinicalOps.labOrderCount}</p>
              <p className="text-xs">results: {data.clinicalOps.labResultCount}</p>
            </div>
            <div className="border rounded p-4">
              <p className="text-sm text-muted-foreground">Bordereaux runs</p>
              <p className="text-2xl font-bold">{data.bordereaux.runsCount}</p>
            </div>
          </div>
          <div className="border rounded p-4">
            <h2 className="font-semibold mb-2">Vetting</h2>
            {data.vetting == null ? (
              <p className="text-sm text-muted-foreground">No vetting case on file.</p>
            ) : (
              <div className="text-sm space-y-1">
                <p>State: {data.vetting.state}</p>
                {data.vetting.decisionAt && (
                  <p>Decided: {new Date(data.vetting.decisionAt).toLocaleString()}</p>
                )}
                {data.vetting.rejectionReason && (
                  <p className="text-red-600">Rejection: {data.vetting.rejectionReason}</p>
                )}
              </div>
            )}
          </div>
          {data.capabilities.items.length > 0 && (
            <div className="border rounded p-4">
              <h2 className="font-semibold mb-2">Service capabilities</h2>
              <ul className="text-sm space-y-1">
                {data.capabilities.items.map((c) => (
                  <li key={c.serviceCode}>
                    {c.serviceName} ({c.serviceCode}) — {c.active ? "active" : "inactive"}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="border rounded p-4">
              <h2 className="font-semibold mb-2">Bank mandates</h2>
              {data.mandates.bankByStatus.length === 0 ? (
                <p className="text-sm text-muted-foreground">None.</p>
              ) : (
                <ul className="text-sm space-y-1">
                  {data.mandates.bankByStatus.map((m) => (
                    <li key={m.status}>
                      {m.status}: {m.count}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="border rounded p-4">
              <h2 className="font-semibold mb-2">Wallet mandates</h2>
              {data.mandates.walletByStatus.length === 0 ? (
                <p className="text-sm text-muted-foreground">None.</p>
              ) : (
                <ul className="text-sm space-y-1">
                  {data.mandates.walletByStatus.map((m) => (
                    <li key={m.status}>
                      {m.status}: {m.count}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
