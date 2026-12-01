/**
 * AgentCommissions.tsx — /agent/commissions (W9-C item 4, 2026-12-01)
 *
 * Agent self-service dashboard: earnings summary cards, payouts table,
 * clawbacks list. PWA web ONLY — RN app stays member-only.
 *
 * Honest states: loading skeletons, empty, error, real data.
 */
import { useState } from "react";

import { trpc } from "@/lib/trpc";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

const fmtNgn = (n: number) =>
  new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN" }).format(n);

const fmtDate = (d: string | Date | null | undefined) =>
  d ? new Date(d).toLocaleDateString("en-NG") : "—";

function statusVariant(s: string) {
  switch (s) {
    case "approved":
      return "default" as const;
    case "pending":
      return "secondary" as const;
    case "reversed":
      return "destructive" as const;
    default:
      return "outline" as const;
  }
}

export default function AgentCommissions() {
  const [offset, setOffset] = useState(0);
  const earnings = trpc.agentCommissions.myEarnings.useQuery();
  const payouts = trpc.agentCommissions.myPayouts.useQuery({ limit: 10, offset });
  const clawbacks = trpc.agentCommissions.myClawbacks.useQuery();

  const isLoading = earnings.isLoading || payouts.isLoading || clawbacks.isLoading;
  const isError = earnings.isError || payouts.isError || clawbacks.isError;

  if (isLoading) {
    return (
      <div className="p-6 space-y-4">
        <h1 className="text-xl font-bold">My commissions</h1>
        <p className="text-sm text-muted-foreground">Loading…</p>
      </div>
    );
  }

  if (isError) {
    return (
      <div className="p-6 space-y-4">
        <h1 className="text-xl font-bold">My commissions</h1>
        <p className="text-sm text-red-600">
          {earnings.error?.message ?? payouts.error?.message ?? clawbacks.error?.message}
        </p>
      </div>
    );
  }

  return (
    <div className="p-6 space-y-6">
      <h1 className="text-xl font-bold">My commissions</h1>

      <div className="grid gap-4 md:grid-cols-3">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium">Total earnings</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-bold">{fmtNgn(earnings.data?.earnings ?? 0)}</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium">Tier</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-bold">{earnings.data?.tier ?? "—"}</p>
            <p className="text-xs text-muted-foreground">Rate: {earnings.data?.rate ?? 0}%</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium">Period</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-2xl font-bold">{earnings.data?.period ?? "—"}</p>
          </CardContent>
        </Card>
      </div>

      <div>
        <h2 className="text-lg font-semibold mb-3">Payouts</h2>
        {payouts.data && payouts.data.payouts.length > 0 ? (
          <>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Amount</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {payouts.data.payouts.map((p: typeof payouts.data.payouts[0]) => (
                  <TableRow key={p.id}>
                    <TableCell>{fmtDate(p.createdAt)}</TableCell>
                    <TableCell>{fmtNgn(Number(p.amount))}</TableCell>
                    <TableCell>
                      <Badge variant={statusVariant(p.status)}>{p.status}</Badge>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <div className="flex gap-2 pt-2">
              <Button
                variant="outline"
                size="sm"
                disabled={offset === 0}
                onClick={() => setOffset((o) => Math.max(0, o - 10))}
              >
                Previous
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={!payouts.data || payouts.data.total <= offset + 10}
                onClick={() => setOffset((o) => o + 10)}
              >
                Next
              </Button>
            </div>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">No payouts recorded.</p>
        )}
      </div>

      <div>
        <h2 className="text-lg font-semibold mb-3">Clawbacks</h2>
        {clawbacks.data && clawbacks.data.clawbacks.length > 0 ? (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead>Amount</TableHead>
                <TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {clawbacks.data.clawbacks.map((c: typeof clawbacks.data.clawbacks[0]) => (
                <TableRow key={c.id}>
                  <TableCell>{fmtDate(c.createdAt)}</TableCell>
                  <TableCell className="text-red-600">{fmtNgn(Number(c.amount))}</TableCell>
                  <TableCell>
                    <Badge variant="destructive">{c.status}</Badge>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <p className="text-sm text-muted-foreground">No clawbacks.</p>
        )}
      </div>
    </div>
  );
}
