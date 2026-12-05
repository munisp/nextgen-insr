/**
 * ClaimStatusTrackerPage.tsx — 2026-12-05 (W48): member-facing claim status
 * tracker wired to memberClaims.statusTimeline (W44). Progress bar over the
 * canonical member journey stages + full event timeline (member-safe labels;
 * internal events render as "Other update", never dropped).
 */
import { useState } from "react";

import { trpc } from "@/lib/trpc";

export default function ClaimStatusTrackerPage() {
  const [claimId, setClaimId] = useState<number | null>(null);
  const [input, setInput] = useState("");
  const { data, isLoading, error } = trpc.memberClaims.statusTimeline.useQuery(
    { id: claimId ?? 0 },
    { enabled: claimId != null, retry: false }
  );

  return (
    <div className="p-6 space-y-6 max-w-3xl mx-auto">
      <h1 className="text-2xl font-bold">Claim Status Tracker</h1>
      <div className="flex gap-2">
        <input
          className="border rounded px-3 py-2 flex-1"
          placeholder="Enter claim ID"
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
        <button
          className="border rounded px-4 py-2 bg-black text-white"
          onClick={() => setClaimId(Number(input) || null)}
        >
          Track
        </button>
      </div>
      {isLoading && <p className="text-center">Loading timeline...</p>}
      {error && (
        <p className="text-center text-red-600">
          {error.message ?? "Claim not found or not yours."}
        </p>
      )}
      {data && (
        <div className="space-y-4">
          <div className="border rounded p-4">
            <h2 className="font-semibold mb-3">Journey</h2>
            <div className="flex gap-1">
              {data.stages.map((s, i) => (
                <div
                  key={s}
                  className={`flex-1 h-2 rounded ${
                    i <= data.currentStageIndex ? "bg-green-600" : "bg-gray-300"
                  }`}
                  title={s.replace(/_/g, " ")}
                />
              ))}
            </div>
            <p className="text-sm mt-2">
              Current status:{" "}
              <span className="font-medium">{data.currentStatus.replace(/_/g, " ")}</span>
            </p>
            {data.currentStageIndex < 0 && (
              <p className="text-xs text-muted-foreground mt-1">
                This claim is off the standard journey path.
              </p>
            )}
          </div>
          <div className="border rounded p-4">
            <h2 className="font-semibold mb-2">Timeline</h2>
            {data.steps.length === 0 ? (
              <p className="text-sm text-muted-foreground">No updates yet.</p>
            ) : (
              <ul className="space-y-3">
                {data.steps.map((st) => (
                  <li key={`${st.eventType}-${st.at}`} className="border-l-2 border-green-600 pl-3">
                    <p className="text-sm font-medium">{st.label}</p>
                    <p className="text-xs text-muted-foreground">
                      {new Date(st.at).toLocaleString()} — {st.description}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
