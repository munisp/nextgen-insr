/**
 * 2026-12-01 (W8-B): Claims staff workbench — single-claim detail + actions.
 * All actions call trpc.claimsStaff.* which DELEGATES to the one real
 * insuranceWorkflows implementations (exclusions enforcement, SoD, caps,
 * fraud gate, claim-keyed settle idempotency). Errors surface honestly —
 * a refused action shows the server's reason, never a fake success.
 * 2026-12-01 (W9-B): Added "Document Fraud" tab — analyze per claim
 * document, verdict card, unavailable state when sidecar down.
 */
import { useState } from "react";
import { Link, useParams } from "wouter";
import { trpc } from "@/lib/trpc";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

export default function ClaimWorkbenchPage() {
  const params = useParams<{ id: string }>();
  const claimId = Number(params.id);
  const utils = trpc.useUtils();

  const detail = trpc.claimsStaff.detail.useQuery(
    { claimId },
    { enabled: Number.isInteger(claimId) && claimId > 0 }
  );

  const [approvedAmount, setApprovedAmount] = useState("");
  const [rejectionReason, setRejectionReason] = useState("");
  const [escalationReason, setEscalationReason] = useState("");
  const [docNote, setDocNote] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionInfo, setActionInfo] = useState<string | null>(null);

  const invalidate = () => {
    void utils.claimsStaff.detail.invalidate({ claimId });
    void utils.claimsStaff.queue.invalidate();
  };
  const onError = (e: { message: string }) => {
    setActionInfo(null);
    setActionError(e.message);
  };
  const onOk = (msg: string) => {
    setActionError(null);
    setActionInfo(msg);
    invalidate();
  };

  const approve = trpc.claimsStaff.adjudicate.useMutation({
    onSuccess: () => onOk("Claim approved."),
    onError,
  });
  const refuse = trpc.claimsStaff.refuse.useMutation({
    onSuccess: () => onOk("Claim rejected."),
    onError,
  });
  const settle = trpc.claimsStaff.settle.useMutation({
    onSuccess: (r: any) =>
      onOk(r?.replayed ? "Already settled — existing payment replayed (no double payment)." : "Settlement executed."),
    onError,
  });
  const escalate = trpc.claimsStaff.escalate.useMutation({
    onSuccess: () => onOk("Claim escalated."),
    onError,
  });
  const requestDocs = trpc.claimsStaff.requestDocuments.useMutation({
    onSuccess: () => onOk("Document request recorded on the claim timeline."),
    onError,
  });

  if (detail.isLoading) return <div className="p-6">Loading claim…</div>;
  if (detail.error)
    return (
      <div className="p-6 text-red-600">
        Failed to load claim: {detail.error.message}{" "}
        <Link href="/admin/claims" className="underline text-blue-600">Back to queue</Link>
      </div>
    );
  const d = detail.data!;
  const busy =
    approve.isPending || refuse.isPending || settle.isPending || escalate.isPending || requestDocs.isPending;

  return (
    <div className="p-6 max-w-5xl mx-auto">
      <Link href="/admin/claims" className="text-sm text-blue-600 underline">
        ← Claims queue
      </Link>
      <h1 className="text-2xl font-semibold mt-2">
        Claim {d.claim.claimNumber}
      </h1>
      <p className="text-sm text-muted-foreground mb-4">
        {d.productName ?? "—"} · Policy {d.policyNumber ?? "—"} · Status{" "}
        <span className="font-medium">{d.claim.status}</span>
      </p>

      {actionError && <p className="text-sm text-red-600 mb-2">Action refused: {actionError}</p>}
      {actionInfo && <p className="text-sm text-green-700 mb-2">{actionInfo}</p>}

      <Tabs defaultValue="overview">
        <TabsList>
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="fraud">Document Fraud</TabsTrigger>
        </TabsList>

        <TabsContent value="overview" className="space-y-4 mt-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <section className="border rounded p-4">
              <h2 className="font-medium mb-2">Facts</h2>
              <dl className="text-sm space-y-1">
                <div><dt className="inline font-medium">Type: </dt><dd className="inline">{d.claim.claimType}</dd></div>
                <div><dt className="inline font-medium">Claimed: </dt><dd className="inline">{String(d.claim.claimedAmount)}</dd></div>
                <div><dt className="inline font-medium">Approved: </dt><dd className="inline">{String(d.claim.approvedAmount ?? "—")}</dd></div>
                <div><dt className="inline font-medium">Sum insured: </dt><dd className="inline">{String(d.sumInsured ?? "—")}</dd></div>
                <div><dt className="inline font-medium">Filed: </dt><dd className="inline">{new Date(d.claim.createdAt).toLocaleString()}</dd></div>
              </dl>
              <h3 className="font-medium mt-3 mb-1">Description</h3>
              <p className="text-sm whitespace-pre-wrap">{d.claim.incidentDescription}</p>
            </section>

            <section className="border rounded p-4">
              <h2 className="font-medium mb-2">Risk & SLA</h2>
              <dl className="text-sm space-y-1">
                <div><dt className="inline font-medium">Fraud suspected: </dt><dd className="inline">{d.fraud.isFraudSuspected ? "YES" : "no"}</dd></div>
                <div><dt className="inline font-medium">Fraud score: </dt><dd className="inline">{d.fraud.fraudScore ?? "—"}</dd></div>
                <div><dt className="inline font-medium">Exclusions check: </dt><dd className="inline">{d.exclusions.excluded ? "EXCLUDED" : "no matching exclusion"}</dd></div>
                <div><dt className="inline font-medium">SLA breaches: </dt><dd className="inline">{d.sla.breaches.length}</dd></div>
                {d.sla.deadlines && (
                  <div><dt className="inline font-medium">Settlement deadline: </dt><dd className="inline">{new Date(d.sla.deadlines.settlementDeadlineAt).toLocaleDateString()}</dd></div>
                )}
                <div><dt className="inline font-medium">Settle-ready: </dt><dd className="inline">
                  {d.settleReadiness.settleable && d.settleReadiness.hasApprovedAmount && d.settleReadiness.hasBeneficiary
                    ? "yes"
                    : `no (${[
                        !d.settleReadiness.settleable ? "terminal" : null,
                        !d.settleReadiness.hasApprovedAmount ? "not approved" : null,
                        !d.settleReadiness.hasBeneficiary ? "no beneficiary of record" : null,
                      ].filter(Boolean).join(", ")})`}
                </dd></div>
              </dl>
            </section>

            <section className="border rounded p-4">
              <h2 className="font-medium mb-2">Documents ({d.documents.length})</h2>
              <ul className="text-sm list-disc pl-4">
                {d.documents.map((doc: any) => (
                  <li key={doc.id}>{doc.fileName ?? doc.documentType ?? `Document #${doc.id}`}</li>
                ))}
                {d.documents.length === 0 && <li className="list-none text-muted-foreground">None uploaded.</li>}
              </ul>
            </section>

            <section className="border rounded p-4">
              <h2 className="font-medium mb-2">Timeline ({d.timeline.length})</h2>
              <ul className="text-sm space-y-1 max-h-48 overflow-auto">
                {d.timeline.map((e: any) => (
                  <li key={e.id}>
                    <span className="text-muted-foreground">{new Date(e.createdAt).toLocaleString()}</span>{" "}
                    — {e.eventType}
                  </li>
                ))}
                {d.timeline.length === 0 && <li className="text-muted-foreground">No events yet.</li>}
              </ul>
            </section>
          </div>

          <section className="border rounded p-4 mt-4">
            <h2 className="font-medium mb-3">Actions</h2>
            <div className="flex flex-wrap gap-3 items-end">
              <label className="text-sm">
                Approved amount
                <input
                  className="border rounded px-2 py-1 ml-2 w-32"
                  value={approvedAmount}
                  onChange={(e) => setApprovedAmount(e.target.value)}
                  placeholder="e.g. 85000"
                  inputMode="decimal"
                />
              </label>
              <button
                className="bg-green-700 text-white rounded px-3 py-1 text-sm disabled:opacity-50"
                disabled={busy || !approvedAmount}
                onClick={() =>
                  approve.mutate({ claimId, decision: "approved", approvedAmount: Number(approvedAmount) })
                }
              >
                Approve
              </button>
              <label className="text-sm">
                Rejection reason
                <input
                  className="border rounded px-2 py-1 ml-2 w-56"
                  value={rejectionReason}
                  onChange={(e) => setRejectionReason(e.target.value)}
                />
              </label>
              <button
                className="bg-red-700 text-white rounded px-3 py-1 text-sm disabled:opacity-50"
                disabled={busy || rejectionReason.trim().length < 3}
                onClick={() => refuse.mutate({ claimId, rejectionReason })}
              >
                Refuse
              </button>
              <button
                className="bg-blue-700 text-white rounded px-3 py-1 text-sm disabled:opacity-50"
                disabled={busy}
                onClick={() => settle.mutate({ claimId, paymentMethod: "bank_transfer" })}
              >
                Settle (payout)
              </button>
              <label className="text-sm">
                Escalation reason
                <input
                  className="border rounded px-2 py-1 ml-2 w-48"
                  value={escalationReason}
                  onChange={(e) => setEscalationReason(e.target.value)}
                />
              </label>
              <button
                className="bg-amber-600 text-white rounded px-3 py-1 text-sm disabled:opacity-50"
                disabled={busy || escalationReason.trim().length < 3}
                onClick={() => escalate.mutate({ claimId, reason: escalationReason })}
              >
                Escalate
              </button>
              <label className="text-sm">
                Document request
                <input
                  className="border rounded px-2 py-1 ml-2 w-56"
                  value={docNote}
                  onChange={(e) => setDocNote(e.target.value)}
                  placeholder="e.g. police report"
                />
              </label>
              <button
                className="bg-slate-700 text-white rounded px-3 py-1 text-sm disabled:opacity-50"
                disabled={busy || docNote.trim().length < 3}
                onClick={() => requestDocs.mutate({ claimId, note: docNote })}
              >
                Request documents
              </button>
            </div>
          </section>
        </TabsContent>

        <TabsContent value="fraud" className="mt-4">
          <DocumentFraudTab claimId={claimId} documents={d.documents} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function DocumentFraudTab({ claimId, documents }: { claimId: number; documents: any[] }) {
  const [analyzedDoc, setAnalyzedDoc] = useState<string | null>(null);

  const health = trpc.cvClaims.documentFraudHealth.useQuery();
  const verdict = trpc.cvClaims.getDocumentFraudVerdict.useQuery({ claimId });
  const analyze = trpc.cvClaims.analyzeDocument.useMutation({
    onSuccess: () => {
      setAnalyzedDoc(null);
      void verdict.refetch();
    },
  });

  const isUnavailable = health.data?.available === false;

  return (
    <div className="space-y-4">
      {isUnavailable ? (
        <div className="p-4 border rounded bg-amber-50 text-sm text-amber-800">
          Document fraud detection service is unavailable — analysis cannot be performed.
          Check the sidecar health.
        </div>
      ) : (
        <div className="text-sm text-muted-foreground">
          Service status: {health.data?.status ?? "checking…"}
        </div>
      )}

      {documents.length === 0 && (
        <p className="text-sm text-muted-foreground">
          No documents on this claim — upload documents before running fraud analysis.
        </p>
      )}

      {documents.length > 0 && (
        <div className="space-y-2">
          <p className="text-sm font-medium">Analyze a document:</p>
          <div className="flex flex-wrap gap-2">
            {documents.map((doc: any) => (
              <Button
                key={doc.id}
                size="sm"
                variant="outline"
                disabled={analyze.isPending || isUnavailable}
                onClick={() => {
                  setAnalyzedDoc(String(doc.id));
                  analyze.mutate({
                    claimId,
                    documentUrl: doc.fileUrl ?? doc.documentUrl,
                  });
                }}
              >
                {analyze.isPending && analyzedDoc === String(doc.id)
                  ? "Analyzing…"
                  : doc.fileName ?? `Doc #${doc.id}`}
              </Button>
            ))}
          </div>
          {analyze.error && (
            <p role="alert" className="text-sm text-destructive">
              {analyze.error.message}
            </p>
          )}
        </div>
      )}

      {verdict.data && (
        <div className="border rounded p-4 space-y-2">
          <div className="flex items-center gap-2">
            <span className="font-medium">Latest verdict</span>
            <Badge variant={verdict.data.isSuspect ? "destructive" : "default"}>
              {verdict.data.isSuspect ? "SUSPECT" : "authentic"}
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            Document: {verdict.data.documentRef}
          </p>
          <p className="text-sm text-muted-foreground">
            Analyzed: {new Date(verdict.data.createdAt).toLocaleString()}
          </p>
          {verdict.data.verdict != null && (
            <pre className="text-xs bg-muted rounded p-2 overflow-auto max-h-40">
              {JSON.stringify(verdict.data.verdict, null, 2)}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
