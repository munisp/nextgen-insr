/**
 * MediaEvidenceAdminPage.tsx — 2026-12-05 (W52a): admin console for the
 * media-evidence embedding procs (W50) and the settlement duplicate gate
 * (W51). Every panel calls the real procs — when MEDIA_EVIDENCE_URL is not
 * configured the PRECONDITION_FAILED error is shown verbatim (honest
 * degraded state, never a fabricated "healthy").
 *
 * Panels:
 *   1. Service status (mediaEvidence.serviceStatus health pass-through);
 *   2. Embed & store (embedAndStore — file picker → base64 → real service);
 *   3. Duplicate check (duplicateCheck — query embedding vs stored corpus);
 *   4. Cross-modal consistency (consistencyCheck — audio↔video per claim).
 */
import { useState } from "react";

import { trpc } from "@/lib/trpc";

function ErrorLine({ message }: { message?: string }) {
  if (!message) return null;
  return <p className="text-sm text-red-600 break-all">{message}</p>;
}

export default function MediaEvidenceAdminPage() {
  // ── 1. Service status ──────────────────────────────────────────────────────
  const status = trpc.mediaEvidence.serviceStatus.useQuery(undefined, { retry: false });

  // ── 2. Embed & store ───────────────────────────────────────────────────────
  const [claimIdInput, setClaimIdInput] = useState("");
  const [kind, setKind] = useState<"audio" | "video">("audio");
  const [fileName, setFileName] = useState<string | null>(null);
  const [mediaB64, setMediaB64] = useState<string | null>(null);
  const embed = trpc.mediaEvidence.embedAndStore.useMutation();

  const onFile = (f: File | undefined) => {
    if (!f) return;
    setFileName(f.name);
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      // Strip the data:...;base64, prefix — the service wants raw base64.
      setMediaB64(result.includes(",") ? result.split(",")[1] : result);
    };
    reader.readAsDataURL(f);
  };

  const submitEmbed = () => {
    const claimId = Number(claimIdInput);
    if (!Number.isInteger(claimId) || claimId <= 0 || !mediaB64) return;
    embed.mutate({ claimId, kind, mediaB64 });
  };

  // ── 3. Duplicate check ─────────────────────────────────────────────────────
  const [embJson, setEmbJson] = useState("");
  const [topK, setTopK] = useState("5");
  const [minSim, setMinSim] = useState("0.98");
  const [embParseError, setEmbParseError] = useState<string | null>(null);
  const dup = trpc.mediaEvidence.duplicateCheck.useMutation();

  const submitDuplicate = () => {
    setEmbParseError(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(embJson);
    } catch {
      setEmbParseError("Embedding must be valid JSON (array of numbers).");
      return;
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every((n) => typeof n === "number")) {
      setEmbParseError("Embedding must be a non-empty JSON array of numbers.");
      return;
    }
    dup.mutate({
      embedding: parsed as number[],
      topK: Math.min(50, Math.max(1, Number(topK) || 5)),
      minSimilarity: Math.min(1, Math.max(0, Number(minSim) || 0.98)),
    });
  };

  // ── 4. Consistency check ───────────────────────────────────────────────────
  const [consClaimInput, setConsClaimInput] = useState("");
  const [consClaimId, setConsClaimId] = useState<number | null>(null);
  const cons = trpc.mediaEvidence.consistencyCheck.useQuery(
    { claimId: consClaimId ?? 0 },
    { enabled: consClaimId != null, retry: false }
  );

  return (
    <div className="p-6 space-y-6 max-w-5xl mx-auto">
      <h1 className="text-2xl font-bold">Media Evidence — Embedding Console</h1>
      <p className="text-sm text-muted-foreground">
        Duplicate-evidence screening (settlement gate W51) and cross-modal consistency. When the
        embedding service is not configured, errors are shown verbatim — nothing here is simulated.
      </p>

      {/* 1. Service status */}
      <div className="border rounded p-4 space-y-1">
        <h2 className="font-semibold">Service status</h2>
        {status.isLoading && <p className="text-sm">Checking…</p>}
        <ErrorLine message={status.error?.message} />
        {status.data && (
          <pre className="text-xs bg-muted rounded p-2 overflow-auto">
            {JSON.stringify(status.data, null, 2)}
          </pre>
        )}
        <button className="border rounded px-3 py-1 text-sm" onClick={() => status.refetch()}>
          Refresh
        </button>
      </div>

      {/* 2. Embed & store */}
      <div className="border rounded p-4 space-y-3">
        <h2 className="font-semibold">Embed &amp; store evidence</h2>
        <div className="flex flex-wrap gap-2 items-center">
          <input
            className="border rounded px-3 py-2 w-40"
            placeholder="Claim ID"
            value={claimIdInput}
            onChange={(e) => setClaimIdInput(e.target.value)}
          />
          <select
            className="border rounded px-3 py-2"
            value={kind}
            onChange={(e) => setKind(e.target.value as "audio" | "video")}
          >
            <option value="audio">audio</option>
            <option value="video">video</option>
          </select>
          <input type="file" accept="audio/*,video/*" onChange={(e) => onFile(e.target.files?.[0])} />
          <button
            className="border rounded px-4 py-2 bg-black text-white disabled:opacity-50"
            disabled={!mediaB64 || !claimIdInput || embed.isPending}
            onClick={submitEmbed}
          >
            {embed.isPending ? "Embedding…" : "Embed & store"}
          </button>
        </div>
        {fileName && <p className="text-xs text-muted-foreground">file: {fileName}</p>}
        <ErrorLine message={embed.error?.message} />
        {embed.data && (
          <p className="text-sm text-green-700">
            Stored embedding #{embed.data.id} (dim {embed.data.dim}).
          </p>
        )}
      </div>

      {/* 3. Duplicate check */}
      <div className="border rounded p-4 space-y-3">
        <h2 className="font-semibold">Duplicate check</h2>
        <textarea
          className="border rounded w-full px-3 py-2 text-xs font-mono"
          rows={4}
          placeholder="Paste query embedding as JSON array, e.g. [0.1, -0.2, …]"
          value={embJson}
          onChange={(e) => setEmbJson(e.target.value)}
        />
        <div className="flex flex-wrap gap-2 items-center">
          <label className="text-sm">topK</label>
          <input
            className="border rounded px-2 py-1 w-16"
            value={topK}
            onChange={(e) => setTopK(e.target.value)}
          />
          <label className="text-sm">min similarity</label>
          <input
            className="border rounded px-2 py-1 w-20"
            value={minSim}
            onChange={(e) => setMinSim(e.target.value)}
          />
          <button
            className="border rounded px-4 py-2 bg-black text-white disabled:opacity-50"
            disabled={!embJson || dup.isPending}
            onClick={submitDuplicate}
          >
            {dup.isPending ? "Scoring…" : "Check duplicates"}
          </button>
        </div>
        <ErrorLine message={embParseError ?? undefined} />
        <ErrorLine message={dup.error?.message} />
        {dup.data && (
          <div className="space-y-1">
            {dup.data.hits.length === 0 && <p className="text-sm">No hits — corpus empty or no matches.</p>}
            {dup.data.hits.map((h) => (
              <div key={h.id} className="flex justify-between border rounded px-3 py-1 text-sm">
                <span>
                  embedding #{h.id} · claim {h.claimId} · {h.kind}
                </span>
                <span className={h.similarity >= Number(minSim || 0.98) ? "text-red-600 font-semibold" : ""}>
                  {h.similarity.toFixed(4)}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 4. Consistency check */}
      <div className="border rounded p-4 space-y-3">
        <h2 className="font-semibold">Cross-modal consistency (audio ↔ video)</h2>
        <div className="flex gap-2 items-center">
          <input
            className="border rounded px-3 py-2 w-40"
            placeholder="Claim ID"
            value={consClaimInput}
            onChange={(e) => setConsClaimInput(e.target.value)}
          />
          <button
            className="border rounded px-4 py-2 bg-black text-white"
            onClick={() => {
              const id = Number(consClaimInput);
              setConsClaimId(Number.isInteger(id) && id > 0 ? id : null);
            }}
          >
            Score
          </button>
        </div>
        {cons.isLoading && consClaimId != null && <p className="text-sm">Scoring…</p>}
        <ErrorLine message={cons.error?.message} />
        {cons.data && (
          <p className="text-sm">
            Claim {cons.data.claimId} consistency similarity:{" "}
            <span className="font-semibold">{cons.data.similarity.toFixed(4)}</span>
          </p>
        )}
      </div>
    </div>
  );
}
