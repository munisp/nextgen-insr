/**
 * actuary/Models.tsx — /actuarial-models (2026-12-01, W8-C item 3, audit
 * gap #7). Pricing-model (rate version) governance over the REAL
 * actuaryAdmin.listRateVersions surface (+ actuary.adequacyMonitor for the
 * selected line's pricing-adequacy alert). actuary-admin gated server-side;
 * FORBIDDEN relayed verbatim. No fabricated model registry — rows shown are
 * the real act_rate_versions.
 */
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import DashboardLayout from "@/components/DashboardLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";

const fmtDate = (d: unknown) =>
  d ? new Date(d as string).toLocaleDateString("en-NG") : "—";

export default function ActuarialModels() {
  const [line, setLine] = useState<string>("");
  const versions = trpc.actuaryAdmin.listRateVersions.useQuery(
    line ? { productLine: line } : undefined
  );
  const adequacy = trpc.actuary.adequacyMonitor.useQuery(
    { line: line || "motor" },
    { retry: false }
  );

  const rows = versions.data?.versions ?? [];

  return (
    <DashboardLayout>
      <div className="p-6 space-y-6">
        <div>
          <h1 className="text-2xl font-bold">Actuarial Models</h1>
          <p className="text-muted-foreground">
            Pricing rate versions and their approval/filing status
          </p>
        </div>

        <div className="space-y-1">
          <label htmlFor="models-line" className="text-sm font-medium">
            Product line (blank = all)
          </label>
          <input
            id="models-line"
            className="flex h-9 w-44 rounded-md border border-input bg-background px-3 py-1 text-sm"
            placeholder="e.g. motor"
            value={line}
            onChange={e => setLine(e.target.value)}
          />
        </div>

        {adequacy.data && adequacy.data.alerts.length > 0 && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">
                Pricing-adequacy alerts — {adequacy.data.line}
              </CardTitle>
            </CardHeader>
            <CardContent className="text-sm space-y-1">
              <p>
                Priced LR {adequacy.data.pricedLR ?? "—"} vs actual LR{" "}
                {adequacy.data.actualLR ?? "—"}
                {adequacy.data.credibility != null
                  ? ` (credibility ${adequacy.data.credibility})`
                  : ""}
              </p>
              {adequacy.data.alerts.map(a => (
                <p key={a.id}>
                  <Badge variant="destructive" className="mr-2">
                    {a.severity}
                  </Badge>
                  {a.lineCode ?? `line #${a.productLineId}`} — priced LR{" "}
                  {a.pricedLossRatio} vs actual LR {a.actualLossRatio}
                </p>
              ))}
            </CardContent>
          </Card>
        )}

        <Card>
          <CardHeader>
            <CardTitle>Rate versions ({rows.length})</CardTitle>
          </CardHeader>
          <CardContent>
            {versions.isLoading ? (
              <div className="space-y-2" aria-busy="true" aria-label="Loading rate versions">
                {[0, 1, 2].map(i => (
                  <div key={i} className="h-10 rounded bg-muted animate-pulse" />
                ))}
              </div>
            ) : versions.error ? (
              <p role="alert" className="text-sm text-destructive">
                {versions.error.message}
              </p>
            ) : rows.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No rate versions on file for this selection.
              </p>
            ) : (
              <div className="space-y-2">
                {rows.map(v => (
                  <div
                    key={v.id}
                    className="border rounded-md p-3 text-sm flex items-center justify-between"
                  >
                    <div>
                      <p className="font-medium">
                        {v.lineCode ?? `line #${v.productLineId}`} v{v.version}{" "}
                        <Badge variant="outline" className="ml-1">
                          {v.status}
                        </Badge>
                      </p>
                      <p className="text-muted-foreground">
                        effective {fmtDate(v.effectiveFrom)} →{" "}
                        {fmtDate(v.effectiveTo)}
                        {v.naicomFilingRef
                          ? ` · NAICOM filing ${v.naicomFilingRef}`
                          : ""}
                        {v.approvedAt
                          ? ` · approved ${fmtDate(v.approvedAt)}`
                          : ""}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </DashboardLayout>
  );
}
