/**
 * LabOrders.tsx — /admin/partners/lab-orders
 * 2026-12-01 (W10-B): Lab orders board + verify action.
 *
 * Real data via trpc.medicalExams.listLabOrders (adminProcedure-gated).
 * Staff can verify results submitted by partner labs.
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
import { AlertTriangle, FlaskConical, CheckCircle, XCircle } from "lucide-react";

const STATUS_OPTIONS = ["", "issued", "scheduled", "completed", "verified", "expired", "rejected"];

function statusColor(status: string) {
  switch (status) {
    case "verified": return "default";
    case "completed": return "secondary";
    case "issued": return "outline";
    case "scheduled": return "outline";
    case "rejected": return "destructive";
    case "expired": return "destructive";
    default: return "outline";
  }
}

export default function LabOrders() {
  const [status, setStatus] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionInfo, setActionInfo] = useState<string | null>(null);
  const [verifyOrderId, setVerifyOrderId] = useState<number | null>(null);

  const utils = trpc.useUtils();

  const query = trpc.medicalExams.listLabOrders.useQuery(
    { status: (status as any) || undefined, limit: 100, offset: 0 },
    {}
  );

  const onError = (e: { message: string }) => setActionError(e.message);
  const onOk = (msg: string) => {
    setActionInfo(msg);
    setActionError(null);
  };

  const verify = trpc.medicalExams.verifyLabResults.useMutation({
    onSuccess: (r: any) => {
      onOk(`Order ${r.orderId} verified: ${r.status}`);
      setVerifyOrderId(null);
      void utils.medicalExams.listLabOrders.invalidate();
    },
    onError,
  });

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <FlaskConical className="h-6 w-6" /> Lab Orders
          </h1>
          <p className="text-sm text-muted-foreground">
            UW-required medical exam orders — issue, track, and verify results. Fail-closed until verified.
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
          aria-label="Filter by order status"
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
              <AlertTriangle className="h-5 w-5" /> Unable to load lab orders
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
              No lab orders match the current filters.
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>ID</TableHead>
                  <TableHead>Application</TableHead>
                  <TableHead>Member</TableHead>
                  <TableHead>Lab Partner</TableHead>
                  <TableHead>Tests</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Expires</TableHead>
                  <TableHead>Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {query.data.items.map((o: any) => (
                  <TableRow key={o.id} className="hover:bg-muted/40">
                    <TableCell>{o.id}</TableCell>
                    <TableCell>{o.applicationId}</TableCell>
                    <TableCell>{o.memberCustomerId}</TableCell>
                    <TableCell>{o.labPartnerId}</TableCell>
                    <TableCell className="text-xs text-muted-foreground max-w-xs truncate">
                      {(o.testCodes as string[]).join(", ")}
                    </TableCell>
                    <TableCell>
                      <Badge variant={statusColor(o.status) as any}>{o.status}</Badge>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {o.expiresAt ? new Date(o.expiresAt).toLocaleDateString() : "—"}
                    </TableCell>
                    <TableCell>
                      {o.status === "completed" && (
                        <div className="flex gap-1">
                          <Button
                            size="sm"
                            variant="default"
                            disabled={verify.isPending}
                            onClick={() => verify.mutate({ orderId: o.id, verified: true })}
                            title="Verify results"
                          >
                            <CheckCircle className="h-3 w-3 mr-1" /> Verify
                          </Button>
                          <Button
                            size="sm"
                            variant="destructive"
                            disabled={verify.isPending}
                            onClick={() => verify.mutate({ orderId: o.id, verified: false })}
                            title="Reject results"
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
