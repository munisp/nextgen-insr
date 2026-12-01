/**
 * MemberLabOrders.tsx — /member/lab-orders
 * 2026-12-01 (W10-B): Member-facing lab order statuses.
 *
 * Real data via trpc.medicalExams.myLabOrderStatuses (protectedProcedure-gated,
 * caller-scoped).
 * NDPR minimization: members see STATUS only — never result flags, vault refs,
 * or diagnosis payloads.
 * Honest states: skeleton loading, error card, empty bar.
 */
import { trpc } from "@/lib/trpc";
import { Badge } from "@/components/ui/badge";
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
import { AlertTriangle, FlaskConical } from "lucide-react";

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

export default function MemberLabOrders() {
  const query = trpc.medicalExams.myLabOrderStatuses.useQuery();

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-xl font-semibold flex items-center gap-2">
          <FlaskConical className="h-5 w-5" /> Medical Exam Orders
        </h2>
        <p className="text-sm text-muted-foreground">
          Status of your underwriting-required lab orders. Results are reviewed by our staff; you will be notified when your policy is ready to proceed.
        </p>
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
            <div className="text-center py-8 text-muted-foreground text-sm border rounded">
              No lab orders on record.
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Order</TableHead>
                  <TableHead>Application</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Expires</TableHead>
                  <TableHead>Created</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {query.data.items.map((o: any) => (
                  <TableRow key={o.id} className="hover:bg-muted/40">
                    <TableCell>#{o.id}</TableCell>
                    <TableCell>#{o.applicationId}</TableCell>
                    <TableCell>
                      <Badge variant={statusColor(o.status) as any}>{o.status}</Badge>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {o.expiresAt ? new Date(o.expiresAt).toLocaleDateString() : "—"}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {o.createdAt ? new Date(o.createdAt).toLocaleDateString() : "—"}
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
