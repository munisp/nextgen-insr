/**
 * actuary/ReserveCalcs.tsx — /reserve-calculations (2026-12-01, W8-C item 3,
 * audit gap #7). Reserve run viewer + approval over the REAL actuary
 * surfaces (actuary.reserveEstimate read, actuaryAdmin.approveRun write —
 * actuary-admin gated server-side; FORBIDDEN relayed verbatim).
 * NOTE: there is no reserve-run TRIGGER surface on main (runs are produced
 * by the actuarial pipeline) — this page is deliberately read + approve
 * only; no fake "run now" button (2026-12-01).
 */
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import DashboardLayout from "@/components/DashboardLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

const LINES = [
  "motor",
  "health",
  "life",
  "property",
  "agriculture",
  "marine",
] as const;

const fmtMoney = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? `₦${n.toLocaleString()}` : "—";
};

export default function ReserveCalcs() {
  const [line, setLine] = useState<string>("motor");
  const [outcome, setOutcome] = useState<string | null>(null);

  const estimate = trpc.actuary.reserveEstimate.useQuery({ line });
  const approve = trpc.actuaryAdmin.approveRun.useMutation({
    onSuccess: async () => {
      setOutcome("Run approved.");
      await estimate.refetch();
    },
    onError: err => setOutcome(err.message),
  });

  // reserveEstimate returns the single latest run for the line
  // ({found, runId, method, status, asOf, ibnr, ...}).
  const run =
    estimate.data && estimate.data.found !== false ? estimate.data : null;

  return (
    <DashboardLayout>
      <div className="p-6 space-y-6">
        <div>
          <h1 className="text-2xl font-bold">Reserve Calculations</h1>
          <p className="text-muted-foreground">
            Latest reserve runs per product line, with actuary-admin approval
          </p>
        </div>

        <div className="space-y-1">
          <label htmlFor="reserve-line" className="text-sm font-medium">
            Product line
          </label>
          <select
            id="reserve-line"
            className="flex h-9 rounded-md border border-input bg-background px-3 py-1 text-sm"
            value={line}
            onChange={e => setLine(e.target.value)}
          >
            {LINES.map(l => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </select>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>Reserve runs — {line}</CardTitle>
          </CardHeader>
          <CardContent>
            {estimate.isLoading ? (
              <div className="space-y-2" aria-busy="true" aria-label="Loading reserve runs">
                {[0, 1].map(i => (
                  <div key={i} className="h-10 rounded bg-muted animate-pulse" />
                ))}
              </div>
            ) : estimate.error ? (
              <p role="alert" className="text-sm text-destructive">
                {estimate.error.message}
              </p>
            ) : estimate.data?.found === false ? (
              <p className="text-sm text-muted-foreground">
                No reserve run on file for '{line}' yet — runs are produced by
                the actuarial pipeline, not from this screen.
              </p>
            ) : run ? (
              <div className="flex items-center justify-between border rounded-md p-3 text-sm">
                <div>
                  <p className="font-medium">
                    Run #{run.runId} — {run.method}{" "}
                    <Badge variant="outline" className="ml-1">
                      {run.status}
                    </Badge>
                  </p>
                  <p className="text-muted-foreground">
                    as of {new Date(run.asOf).toLocaleDateString("en-NG")} ·
                    IBNR {fmtMoney(run.ibnr)}
                  </p>
                </div>
                {run.status === "draft" && (
                  <Button
                    size="sm"
                    disabled={approve.isPending}
                    onClick={() =>
                      approve.mutate({ kind: "reserve", id: run.runId })
                    }
                  >
                    Approve
                  </Button>
                )}
              </div>
            ) : null}
            <p role="status" className="text-sm mt-2">
              {outcome}
            </p>
          </CardContent>
        </Card>
      </div>
    </DashboardLayout>
  );
}
