/**
 * actuary/Reports.tsx — /actuarial-reports (2026-12-01, W8-C item 3, audit
 * gap #7). Actuarial reporting over the REAL actuary.capitalReport +
 * actuary.adequacyMonitor surfaces (actuary-admin gated server-side;
 * FORBIDDEN relayed verbatim). Capital report lines render server-returned
 * rows only; adequacy monitor renders the server's real alert rows.
 */
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import DashboardLayout from "@/components/DashboardLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";

export default function ActuarialReports() {
  const [line, setLine] = useState("motor");
  // capitalReport is portfolio-wide (input: {asOf?} — no line filter).
  const capital = trpc.actuary.capitalReport.useQuery({});
  const adequacy = trpc.actuary.adequacyMonitor.useQuery({ line });

  return (
    <DashboardLayout>
      <div className="p-6 space-y-6">
        <div>
          <h1 className="text-2xl font-bold">Actuarial Reports</h1>
          <p className="text-muted-foreground">
            Regulatory capital position and pricing-adequacy monitoring
          </p>
        </div>

        <div className="space-y-1">
          <label htmlFor="reports-line" className="text-sm font-medium">
            Product line
          </label>
          <input
            id="reports-line"
            className="flex h-9 w-44 rounded-md border border-input bg-background px-3 py-1 text-sm"
            value={line}
            onChange={e => setLine(e.target.value)}
          />
        </div>

        <Card>
          <CardHeader>
            <CardTitle>Capital report (portfolio-wide)</CardTitle>
          </CardHeader>
          <CardContent>
            {capital.isLoading ? (
              <div className="space-y-2" aria-busy="true" aria-label="Loading capital report">
                {[0, 1].map(i => (
                  <div key={i} className="h-10 rounded bg-muted animate-pulse" />
                ))}
              </div>
            ) : capital.error ? (
              <p role="alert" className="text-sm text-destructive">
                {capital.error.message}
              </p>
            ) : capital.data ? (
              <div className="text-sm space-y-1">
                {Object.entries(capital.data).map(([k, v]) => (
                  <p key={k}>
                    <span className="font-medium">{k}:</span>{" "}
                    {typeof v === "object" ? JSON.stringify(v) : String(v)}
                  </p>
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                No capital report on file for this line.
              </p>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Pricing adequacy — {line}</CardTitle>
          </CardHeader>
          <CardContent>
            {adequacy.isLoading ? (
              <div className="space-y-2" aria-busy="true" aria-label="Loading adequacy monitor">
                {[0, 1].map(i => (
                  <div key={i} className="h-10 rounded bg-muted animate-pulse" />
                ))}
              </div>
            ) : adequacy.error ? (
              <p role="alert" className="text-sm text-destructive">
                {adequacy.error.message}
              </p>
            ) : adequacy.data ? (
              <div className="text-sm space-y-1">
                {Object.entries(adequacy.data).map(([k, v]) => (
                  <p key={k}>
                    <span className="font-medium">{k}:</span>{" "}
                    {Array.isArray(v) && v.length === 0 ? (
                      <span className="text-muted-foreground">none</span>
                    ) : typeof v === "object" ? (
                      JSON.stringify(v)
                    ) : (
                      String(v)
                    )}
                  </p>
                ))}
              </div>
            ) : null}
          </CardContent>
        </Card>
      </div>
    </DashboardLayout>
  );
}
