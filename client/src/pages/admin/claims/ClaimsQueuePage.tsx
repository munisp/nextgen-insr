/**
 * 2026-12-01 (W8-B): Claims staff workbench — queue view.
 * Real data via trpc.claimsStaff.queue (adminProcedure-gated): real claim
 * states, SLA-breach-first ordering, status/breach/escalated filters.
 */
import { useState } from "react";
import { Link } from "wouter";
import { trpc } from "@/lib/trpc";

const STATUS_OPTIONS = [
  "",
  "submitted",
  "under_review",
  "investigation",
  "approved",
  "partially_approved",
  "escalated",
  "rejected",
  "paid",
];

export default function ClaimsQueuePage() {
  const [status, setStatus] = useState("");
  const [slaBreachOnly, setSlaBreachOnly] = useState(false);
  const [escalatedOnly, setEscalatedOnly] = useState(false);

  const query = trpc.claimsStaff.queue.useQuery({
    status: status || undefined,
    slaBreachOnly: slaBreachOnly || undefined,
    escalatedOnly: escalatedOnly || undefined,
    limit: 50,
    offset: 0,
  });

  return (
    <div className="p-6 max-w-6xl mx-auto">
      <h1 className="text-2xl font-semibold mb-1">Claims Queue</h1>
      <p className="text-sm text-muted-foreground mb-4">
        Staff workbench — SLA breaches surface first. Every row is a live claim.
      </p>

      <div className="flex flex-wrap gap-3 items-center mb-4">
        <select
          aria-label="Filter by claim status" // 2026-12-01 (W8-C item 5): unlabeled control
          className="border rounded px-2 py-1 text-sm"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          {STATUS_OPTIONS.map((s) => (
            <option key={s} value={s}>
              {s === "" ? "All statuses" : s}
            </option>
          ))}
        </select>
        <label className="flex items-center gap-1 text-sm">
          <input
            type="checkbox"
            checked={slaBreachOnly}
            onChange={(e) => setSlaBreachOnly(e.target.checked)}
          />
          SLA breached only
        </label>
        <label className="flex items-center gap-1 text-sm">
          <input
            type="checkbox"
            checked={escalatedOnly}
            onChange={(e) => setEscalatedOnly(e.target.checked)}
          />
          Escalated only
        </label>
      </div>

      {query.isLoading && <p className="text-sm">Loading claims…</p>}
      {query.error && (
        <p className="text-sm text-red-600">
          Failed to load the claims queue: {query.error.message}
        </p>
      )}

      {query.data && (
        <table className="w-full text-sm border-collapse">
          <thead>
            <tr className="text-left border-b">
              <th className="py-2 pr-3">Claim</th>
              <th className="py-2 pr-3">Status</th>
              <th className="py-2 pr-3">Type</th>
              <th className="py-2 pr-3">Policy</th>
              <th className="py-2 pr-3">Product</th>
              <th className="py-2 pr-3">Claimed</th>
              <th className="py-2 pr-3">Filed</th>
              <th className="py-2 pr-3">SLA</th>
            </tr>
          </thead>
          <tbody>
            {query.data.items.map((c: any) => (
              <tr key={c.id} className="border-b hover:bg-muted/40">
                <td className="py-2 pr-3">
                  <Link href={`/admin/claims/${c.id}`} className="text-blue-600 underline">
                    {c.claimNumber}
                  </Link>
                </td>
                <td className="py-2 pr-3">{c.status}</td>
                <td className="py-2 pr-3">{c.claimType}</td>
                <td className="py-2 pr-3">{c.policyNumber ?? "—"}</td>
                <td className="py-2 pr-3">{c.productName ?? "—"}</td>
                <td className="py-2 pr-3">{String(c.claimedAmount ?? "—")}</td>
                <td className="py-2 pr-3">
                  {c.createdAt ? new Date(c.createdAt).toLocaleDateString() : "—"}
                </td>
                <td className="py-2 pr-3">
                  {c.slaBreached ? (
                    <span className="text-red-600 font-medium">BREACHED</span>
                  ) : (
                    "ok"
                  )}
                </td>
              </tr>
            ))}
            {query.data.items.length === 0 && (
              <tr>
                <td colSpan={8} className="py-6 text-center text-muted-foreground">
                  No claims match the current filters.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      )}
    </div>
  );
}
