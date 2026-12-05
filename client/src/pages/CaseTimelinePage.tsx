/**
 * CaseTimelinePage.tsx — 2026-12-05 (W48): unified support case timeline
 * wired to helpDesk.caseTimeline (W46). Merges chat messages + omnichannel
 * intake events (WhatsApp/SMS/voice/email/Chatwoot/USSD/web) into one
 * chronological view. Nonexistent ticket renders an honest "not found".
 */
import { useState } from "react";

import { trpc } from "@/lib/trpc";

export default function CaseTimelinePage() {
  const [ticketId, setTicketId] = useState<number | null>(null);
  const [input, setInput] = useState("");
  const { data, isLoading, error } = trpc.helpDesk.caseTimeline.useQuery(
    { id: ticketId ?? 0 },
    { enabled: ticketId != null, retry: false }
  );

  return (
    <div className="p-6 space-y-6 max-w-3xl mx-auto">
      <h1 className="text-2xl font-bold">Support Case Timeline</h1>
      <p className="text-sm text-muted-foreground">
        All channels — WhatsApp, SMS, voice, email, Chatwoot, USSD, web — land
        in the same case timeline.
      </p>
      <div className="flex gap-2">
        <input
          className="border rounded px-3 py-2 flex-1"
          placeholder="Enter case/ticket ID"
          value={input}
          onChange={(e) => setInput(e.target.value)}
        />
        <button
          className="border rounded px-4 py-2 bg-black text-white"
          onClick={() => setTicketId(Number(input) || null)}
        >
          Load
        </button>
      </div>
      {isLoading && <p className="text-center">Loading timeline...</p>}
      {error && (
        <p className="text-center text-red-600">{error.message ?? "Case unavailable."}</p>
      )}
      {data == null && !isLoading && !error && ticketId != null && (
        <p className="text-center text-muted-foreground">Case not found.</p>
      )}
      {data && (
        <div className="space-y-4">
          <div className="border rounded p-4">
            <h2 className="font-semibold mb-1">{data.ticket.subject ?? `Case #${data.ticket.id}`}</h2>
            <p className="text-xs text-muted-foreground">
              status: {data.ticket.status} · messages: {data.messageCount} · intake events:{" "}
              {data.intakeCount}
            </p>
          </div>
          <div className="border rounded p-4">
            <h2 className="font-semibold mb-2">Timeline</h2>
            {data.timeline.length === 0 ? (
              <p className="text-sm text-muted-foreground">No activity yet.</p>
            ) : (
              <ul className="space-y-3">
                {data.timeline.map((ev, i) => (
                  <li key={i} className="border-l-2 border-green-600 pl-3">
                    <p className="text-xs text-muted-foreground">
                      {new Date(String(ev.at)).toLocaleString()} · {ev.kind}
                      {"channel" in ev && ev.channel ? ` · ${ev.channel}` : ""}
                      {"senderType" in ev && ev.senderType ? ` · ${ev.senderType}` : ""}
                      {ev.senderName ? ` · ${ev.senderName}` : ""}
                    </p>
                    <p className="text-sm">
                      {"content" in ev && ev.content ? ev.content : `intake event (${"status" in ev ? String(ev.status) : "received"})`}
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
