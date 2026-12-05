/**
 * PlainPolicySummaryPage.tsx — 2026-12-05 (W48): member-facing plain-language
 * policy summary wired to memberPolicies.plainSummary (W44). Renders the
 * deterministic summary from the real policy + product rows; unknown fields
 * are surfaced under "Not recorded" — nothing fabricated.
 */
import { useState } from "react";

import { trpc } from "@/lib/trpc";

export default function PlainPolicySummaryPage() {
  const [policyId, setPolicyId] = useState<number | null>(null);
  const [input, setInput] = useState("");
  const { data, isLoading, error } = trpc.memberPolicies.plainSummary.useQuery(
    { policyId: policyId ?? 0 },
    { enabled: policyId != null, retry: false }
  );

  return (
    <div className="p-6 space-y-6 max-w-3xl mx-auto">
      <h1 className="text-2xl font-bold">Plain-language Policy Summary</h1>
      <p className="text-sm text-muted-foreground">
        Your policy explained in plain words, generated from the policy on
        file. Fields not on file are marked under &quot;Not recorded&quot;.
      </p>
      <div className="flex gap-2">
        <input
          className="border rounded px-3 py-2 flex-1"
          placeholder="Enter policy ID"
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
        <button
          className="border rounded px-4 py-2 bg-black text-white"
          onClick={() => setPolicyId(Number(input) || null)}
        >
          Load
        </button>
      </div>
      {isLoading && <p className="text-center">Loading summary...</p>}
      {error && (
        <p className="text-center text-red-600">
          {error.message ?? "Policy not found or not yours."}
        </p>
      )}
      {data && (
        <div className="space-y-4">
          <div className="border rounded p-4">
            <h2 className="font-semibold mb-2">Summary</h2>
            <p className="text-sm">{data.summary}</p>
          </div>
          <div className="border rounded p-4">
            <h2 className="font-semibold mb-2">What it covers</h2>
            <ul className="list-disc pl-5 text-sm">
              {data.covers.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          </div>
          {data.keyFacts.length > 0 && (
            <div className="border rounded p-4">
              <h2 className="font-semibold mb-2">Key facts</h2>
              <dl className="text-sm space-y-1">
                {data.keyFacts.map((f) => (
                  <div key={f.label} className="flex gap-2">
                    <dt className="font-medium w-32">{f.label}</dt>
                    <dd>{f.value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
          {data.notRecorded.length > 0 && (
            <div className="border rounded p-4">
              <h2 className="font-semibold mb-2">Not recorded</h2>
              <ul className="list-disc pl-5 text-sm">
                {data.notRecorded.map((f) => (
                  <li key={f}>{f}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
