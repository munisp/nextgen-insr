/**
 * underwriting/Queue.tsx — /underwriting-queue (2026-12-01, W8-C item 1,
 * audit gap #4). Underwriter referral workbench over the REAL W5-C
 * `underwritingReferrals.queue` surface (staff/underwriter gated
 * server-side via resolveCallerAuthority — a member role gets the server's
 * FORBIDDEN, surfaced honestly here).
 *
 * Data: trpc.underwritingReferrals.queue (status/coverage filters, SLA due
 * + breach flags computed server-side). Row click → /risk-assessment?
 * applicationId=<id> (the W8-C RiskAssessment detail page).
 * Honest states: loading skeleton, error (incl. FORBIDDEN), empty queue.
 * NOTE: the server has no "assign" procedure (decisions are self-claimed by
 * the deciding underwriter) — assignment UI is deliberately omitted, not
 * faked (2026-12-01).
 */
import { useState } from "react";
import { Link } from "wouter";
import { trpc } from "@/lib/trpc";
import DashboardLayout from "@/components/DashboardLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { AlertTriangle, Clock } from "lucide-react";

const STATUS_OPTIONS = [
  { value: "all", label: "All open" },
  { value: "referred", label: "Referred" },
  { value: "pending", label: "Pending" },
  { value: "info_requested", label: "Info requested" },
] as const;

const fmtMoney = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? `₦${n.toLocaleString()}` : "—";
};

export default function UnderwritingQueue() {
  const [status, setStatus] = useState<string>("all");
  const [coverageType, setCoverageType] = useState<string>("");
  const query = trpc.underwritingReferrals.queue.useQuery({
    status: status as "all" | "referred" | "pending" | "info_requested",
    ...(coverageType ? { coverageType } : {}),
    limit: 100,
    offset: 0,
  });

  const rows = query.data ?? [];

  return (
    <DashboardLayout>
      <div className="p-6 space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-bold">Underwriting Queue</h1>
            <p className="text-muted-foreground">
              Referrals awaiting an underwriting decision (SLA-tracked)
            </p>
          </div>
          <Button
            variant="outline"
            onClick={() => query.refetch()}
            disabled={query.isFetching}
          >
            {query.isFetching ? "Refreshing…" : "Refresh"}
          </Button>
        </div>

        {/* a11y: filters are labelled controls (W8-C item 5) */}
        <div className="flex flex-wrap gap-3 items-end">
          <div className="space-y-1">
            <label htmlFor="uw-status-filter" className="text-sm font-medium">
              Status
            </label>
            <Select value={status} onValueChange={setStatus}>
              <SelectTrigger id="uw-status-filter" className="w-44">
                <SelectValue placeholder="Status" />
              </SelectTrigger>
              <SelectContent>
                {STATUS_OPTIONS.map(o => (
                  <SelectItem key={o.value} value={o.value}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <label htmlFor="uw-coverage-filter" className="text-sm font-medium">
              Coverage type
            </label>
            <input
              id="uw-coverage-filter"
              className="flex h-9 w-44 rounded-md border border-input bg-background px-3 py-1 text-sm"
              placeholder="e.g. motor (blank = all)"
              value={coverageType}
              onChange={e => setCoverageType(e.target.value)}
            />
          </div>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>Open referrals ({rows.length})</CardTitle>
          </CardHeader>
          <CardContent>
            {query.isLoading ? (
              <div className="space-y-2" aria-busy="true" aria-label="Loading referrals">
                {[0, 1, 2].map(i => (
                  <div key={i} className="h-10 rounded bg-muted animate-pulse" />
                ))}
              </div>
            ) : query.error ? (
              <p role="alert" className="text-sm text-destructive">
                {query.error.message}
              </p>
            ) : rows.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No referrals match these filters — the queue is clear.
              </p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Application</TableHead>
                    <TableHead>Product</TableHead>
                    <TableHead>Sum insured</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>SLA due</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map(r => (
                    <TableRow key={r.id}>
                      <TableCell>
                        <Link
                          href={`/risk-assessment?applicationId=${r.id}`}
                          className="font-medium underline underline-offset-2"
                        >
                          {r.applicationRef}
                        </Link>
                      </TableCell>
                      <TableCell>{r.productName ?? "—"}</TableCell>
                      <TableCell>{fmtMoney(r.sumInsured)}</TableCell>
                      <TableCell>
                        <Badge variant="outline">{r.status}</Badge>
                      </TableCell>
                      <TableCell>
                        <span className="inline-flex items-center gap-1">
                          {r.slaBreached ? (
                            <>
                              <AlertTriangle
                                className="h-4 w-4 text-destructive"
                                aria-label="SLA breached"
                              />
                              <span className="text-destructive">
                                {new Date(r.slaDueAt).toLocaleDateString("en-NG")}
                              </span>
                            </>
                          ) : (
                            <>
                              <Clock className="h-4 w-4" aria-hidden="true" />
                              {new Date(r.slaDueAt).toLocaleDateString("en-NG")}
                            </>
                          )}
                        </span>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>
    </DashboardLayout>
  );
}
