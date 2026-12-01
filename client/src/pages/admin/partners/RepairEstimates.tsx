/**
 * RepairEstimates.tsx — /admin/partners/repair-estimates
 * 2026-12-01 (W10-B): Repair estimate queue + approve/reject.
 *
 * Real data via trpc.partnerNetwork.listRepairEstimates (adminProcedure-gated).
 * Approved amounts feed claims settlement via the REAL claimsStaff core (B3).
 * Honest states: skeleton loading, error card, empty bar.
 */
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Skeleton } from "@/components/ui/skeleton";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { AlertTriangle, Wrench, CheckCircle, XCircle } from "lucide-react";

const STATUS_OPTIONS = ["", "submitted", "approved", "rejected", "supplemented"];

function statusColor(status: string) {
  switch (status) {
    case "approved": return "default";
    case "submitted": return "secondary";
    case "supplemented": return "outline";
    case "rejected": return "destructive";
    default: return "outline";
  }
}

export default function RepairEstimates() {
  const [status, setStatus] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionInfo, setActionInfo] = useState<string | null>(null);

  const utils = trpc.useUtils();

  const query = trpc.partnerNetwork.listRepairEstimates.useQuery(
    { status: (status as any) || undefined, limit: 100, offset: 0 },
    {}
  );

  const onError = (e: { message: string }) => setActionError(e.message);
  const onOk = (msg: string) => {
    setActionInfo(msg);
    setActionError(null);
  };

  const decide = trpc.partnerNetwork.decideRepairEstimate.useMutation({
    onSuccess: (r: any) => {
      onOk(`Estimate ${r.estimateId} ${r.decision}`);
      void utils.partnerNetwork.listRepairEstimates.invalidate();
    },
    onError,
  });

  const formatKobo = (kobo: number) => {
    if (kobo == null) return "—";
    return `₦${(kobo / 100).toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  };

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <Wrench className="h-6 w-6" /> Repair Estimates
          </h1>
          <p className="text-sm text-muted-foreground">
            Repair shop estimates for motor claims — staff approve/reject. Approved amounts feed settlement via claimsStaff core (B3).
          </p>
        </div>
      </div>

      {actionInfo && (
        <div className="bg-green-50 text-green-800 text-sm px-3 py-2 rounded border border-green-200">
          {actionInfo}
        </div>
      )}
      {actionError && (
        <div className="bg-red-50 text-red-700 text-sm px-3 py-2 rounded border border-red-200">
          {actionError}
        </div>
      )}

      <div className="flex flex-wrap gap-3 items-center">
        <select
          aria-label="Filter by estimate status"
          className="border rounded px-2 py-1 text-sm"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          {STATUS_OPTIONS.map((s) => (
            <option key={s} value={s}>{s || "All statuses"}</option>
          ))}
        </select>
      </div>

      {query.isLoading && (
        <div className="space-y-2">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
        </div>
      )}

      {query.error && (
        <Card className="border-destructive/40">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-destructive text-base">
              <AlertTriangle className="h-5 w-5" /> Unable to load repair estimates
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-muted-foreground">{query.error.message}</p>
          </CardContent>
        </Card>
      )}

      {query.data && (
        <>
          {query.data.items.length === 0 ? (
            <div className="text-center py-10 text-muted-foreground text-sm border rounded">
              No repair estimates match the current filters.
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>ID</TableHead>
                  <TableHead>Claim</TableHead>
                  <TableHead>Partner</TableHead>
                  <TableHead>Items</TableHead>
                  <TableHead>Total</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Created</TableHead>
                  <TableHead>Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {query.data.items.map((e: any) => (
                  <TableRow key={e.id} className="hover:bg-muted/40">
                    <TableCell>{e.id}</TableCell>
                    <TableCell>{e.claimId}</TableCell>
                    <TableCell>{e.partnerId}</TableCell>
                    <TableCell className="text-xs text-muted-foreground max-w-xs truncate">
                      {(e.items as any[]).map((it) => it.partName).join(", ")}
                    </TableCell>
                    <TableCell className="font-medium">{formatKobo(e.totalKobo)}</TableCell>
                    <TableCell>
                      <Badge variant={statusColor(e.status) as any}>{e.status}</Badge>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {e.createdAt ? new Date(e.createdAt).toLocaleDateString() : "—"}
                    </TableCell>
                    <TableCell>
                      {(e.status === "submitted" || e.status === "supplemented") && (
                        <div className="flex gap-1">
                          <Button
                            size="sm"
                            variant="default"
                            disabled={decide.isPending}
                            onClick={() => decide.mutate({ estimateId: e.id, decision: "approved" })}
                          >
                            <CheckCircle className="h-3 w-3 mr-1" /> Approve
                          </Button>
                          <Button
                            size="sm"
                            variant="destructive"
                            disabled={decide.isPending}
                            onClick={() => decide.mutate({ estimateId: e.id, decision: "rejected" })}
                          >
                            <XCircle className="h-3 w-3 mr-1" /> Reject
                          </Button>
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </>
      )}
    </div>
  );
}
