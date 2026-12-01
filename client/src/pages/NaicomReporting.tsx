/**
 * NaicomReporting.tsx — /naicom-reporting (2026-12-01, W8-C item 2, audit
 * gap #6). NAICOM compliance reporting over the REAL W5-C
 * `naicomCompliance` router (admin-gated server-side; the UI relays the
 * server's FORBIDDEN verbatim). Five tabs, one per real procedure group:
 *   Compulsory Lines  — getCompulsoryLines (NIIRA 2025 lines + min covers)
 *   NPNC              — bulkNPNCScan (batch) + checkNoPremiumNoCover (single)
 *   Claims SLA        — getClaimsSLAStatus (date window)
 *   Statutory Return  — generateStatutoryReturn (quarter/year/type, JSON)
 *   NDPR + Insurtech  — getNDPRComplianceStatus / getInsurtechGuidelines
 * Honest states everywhere: loading, error verbatim, empty.
 */
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import DashboardLayout from "@/components/DashboardLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

const iso = (d: Date) => d.toISOString().slice(0, 10);

export default function NaicomReporting() {
  const [policyId, setPolicyId] = useState("");
  const [npncCoverage, setNpncCoverage] = useState("motor");
  const [singleRequested, setSingleRequested] = useState(false);
  const [scanResult, setScanResult] = useState<string | null>(null);
  const [from, setFrom] = useState(iso(new Date(Date.now() - 90 * 86_400_000)));
  const [to, setTo] = useState(iso(new Date()));
  const [quarter, setQuarter] = useState(
    Math.ceil((new Date().getMonth() + 1) / 3)
  );
  const [year, setYear] = useState(new Date().getFullYear());
  const [returnType, setReturnType] = useState<
    | "quarterly_returns"
    | "annual_report"
    | "claims_experience"
    | "solvency_report"
    | "premium_register"
  >("quarterly_returns");

  const linesQuery = trpc.naicomCompliance.getCompulsoryLines.useQuery();
  // date inputs are ISO strings (server schema takes strings, not Dates).
  const slaQuery = trpc.naicomCompliance.getClaimsSLAStatus.useQuery({
    dateFrom: from,
    dateTo: to,
  });
  const ndprQuery = trpc.naicomCompliance.getNDPRComplianceStatus.useQuery();
  const insurtechQuery =
    trpc.naicomCompliance.getInsurtechGuidelines.useQuery();

  const bulkScan = trpc.naicomCompliance.bulkNPNCScan.useMutation({
    onSuccess: data =>
      setScanResult(
        `Scan complete: ${data.scanned} overdue policies found, ${data.suspended} suspended, ${data.notified} notified, ${data.errors.length} errors.`
      ),
    onError: err => setScanResult(err.message),
  });
  // checkNoPremiumNoCover is a QUERY (read-only compliance check).
  const singleCheck = trpc.naicomCompliance.checkNoPremiumNoCover.useQuery(
    { policyId: Number(policyId), coverageType: npncCoverage },
    { enabled: singleRequested && Number(policyId) > 0, retry: false }
  );
  const singleText = singleRequested
    ? singleCheck.isLoading
      ? "Checking…"
      : singleCheck.error
        ? singleCheck.error.message
        : singleCheck.data
          ? singleCheck.data.compliant
            ? "Policy is NPNC-compliant — premium payment on file."
            : `NON-COMPLIANT: ${singleCheck.data.reason ?? ""} (action: ${"action" in singleCheck.data ? singleCheck.data.action : "n/a"})`
          : null
    : null;
  const statutory = trpc.naicomCompliance.generateStatutoryReturn.useMutation({
    onSuccess: () => setScanResult(null),
  });

  return (
    <DashboardLayout>
      <div className="p-6 space-y-6">
        <div>
          <h1 className="text-2xl font-bold">NAICOM Compliance Reporting</h1>
          <p className="text-muted-foreground">
            NIIRA 2025 compulsory lines, No-Premium-No-Cover, claims SLAs,
            statutory returns, NDPR &amp; insurtech sandbox status
          </p>
        </div>

        <Tabs defaultValue="lines">
          <TabsList aria-label="NAICOM report sections">
            <TabsTrigger value="lines">Compulsory Lines</TabsTrigger>
            <TabsTrigger value="npnc">NPNC</TabsTrigger>
            <TabsTrigger value="sla">Claims SLA</TabsTrigger>
            <TabsTrigger value="statutory">Statutory Return</TabsTrigger>
            <TabsTrigger value="ndpr">NDPR &amp; Insurtech</TabsTrigger>
          </TabsList>

          <TabsContent value="lines">
            <Card>
              <CardHeader>
                <CardTitle>Compulsory insurance lines (NIIRA 2025)</CardTitle>
              </CardHeader>
              <CardContent>
                {linesQuery.isLoading ? (
                  <p className="text-sm" aria-busy="true">Loading…</p>
                ) : linesQuery.error ? (
                  <p role="alert" className="text-sm text-destructive">
                    {linesQuery.error.message}
                  </p>
                ) : linesQuery.data ? (
                  <div className="text-sm space-y-2">
                    <p className="text-muted-foreground">
                      {linesQuery.data.legalFramework} —{" "}
                      {linesQuery.data.regulator}
                    </p>
                    <ul className="space-y-2">
                      {linesQuery.data.lines.map(l => (
                        <li key={l.code}>
                          <span className="font-medium">{l.name}</span>{" "}
                          <Badge variant="outline" className="ml-1">
                            {l.code}
                          </Badge>
                          {"minSumInsured" in l && typeof l.minSumInsured === "number"
                            ? ` — min cover ₦${l.minSumInsured.toLocaleString()}`
                            : ""}
                          {"penalty" in l && l.penalty
                            ? ` — penalty: ${String(l.penalty)}`
                            : ""}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="npnc">
            <Card>
              <CardHeader>
                <CardTitle>No Premium, No Cover</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="flex items-end gap-3">
                  <div className="space-y-1">
                    <label htmlFor="npnc-coverage" className="text-sm font-medium">
                      Coverage type
                    </label>
                    <input
                      id="npnc-coverage"
                      className="flex h-9 w-32 rounded-md border border-input bg-background px-3 py-1 text-sm"
                      value={npncCoverage}
                      onChange={e => setNpncCoverage(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="npnc-policy-id" className="text-sm font-medium">
                      Policy ID
                    </label>
                    <input
                      id="npnc-policy-id"
                      inputMode="numeric"
                      className="flex h-9 w-40 rounded-md border border-input bg-background px-3 py-1 text-sm"
                      value={policyId}
                      onChange={e => setPolicyId(e.target.value)}
                    />
                  </div>
                  <Button
                    variant="outline"
                    disabled={!policyId.trim() || singleCheck.isLoading}
                    onClick={() => {
                      setSingleRequested(true);
                      void singleCheck.refetch();
                    }}
                  >
                    Check policy
                  </Button>
                  <Button
                    disabled={bulkScan.isPending}
                    onClick={() => bulkScan.mutate({})}
                  >
                    {bulkScan.isPending ? "Scanning…" : "Run full NPNC scan"}
                  </Button>
                </div>
                <p role="status" className="text-sm">
                  {singleText}
                </p>
                <p role="status" className="text-sm">
                  {scanResult}
                </p>
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="sla">
            <Card>
              <CardHeader>
                <CardTitle>Claims settlement SLA</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="flex items-end gap-3">
                  <div className="space-y-1">
                    <label htmlFor="sla-from" className="text-sm font-medium">
                      From
                    </label>
                    <input
                      id="sla-from"
                      type="date"
                      className="flex h-9 rounded-md border border-input bg-background px-3 py-1 text-sm"
                      value={from}
                      onChange={e => setFrom(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="sla-to" className="text-sm font-medium">
                      To
                    </label>
                    <input
                      id="sla-to"
                      type="date"
                      className="flex h-9 rounded-md border border-input bg-background px-3 py-1 text-sm"
                      value={to}
                      onChange={e => setTo(e.target.value)}
                    />
                  </div>
                </div>
                {slaQuery.isLoading ? (
                  <p className="text-sm" aria-busy="true">Loading…</p>
                ) : slaQuery.error ? (
                  <p role="alert" className="text-sm text-destructive">
                    {slaQuery.error.message}
                  </p>
                ) : slaQuery.data ? (
                  <div className="text-sm space-y-1">
                    <p>
                      {slaQuery.data.totalClaims} claims ({slaQuery.data.settledClaims} settled,{" "}
                      {slaQuery.data.pendingClaims} pending) — compliance score{" "}
                      {slaQuery.data.complianceScore}%
                    </p>
                    <p>
                      Acknowledgement SLA breaches: {slaQuery.data.slaBreaches.acknowledgement.count}{" "}
                      (SLA {slaQuery.data.slaBreaches.acknowledgement.slaHours}h) · Settlement
                      breaches: {slaQuery.data.slaBreaches.settlement.count}
                    </p>
                  </div>
                ) : null}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="statutory">
            <Card>
              <CardHeader>
                <CardTitle>Statutory returns</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="flex items-end gap-3 flex-wrap">
                  <div className="space-y-1">
                    <label htmlFor="stat-quarter" className="text-sm font-medium">
                      Quarter
                    </label>
                    <select
                      id="stat-quarter"
                      className="flex h-9 rounded-md border border-input bg-background px-3 py-1 text-sm"
                      value={quarter}
                      onChange={e => setQuarter(Number(e.target.value))}
                    >
                      {[1, 2, 3, 4].map(q => (
                        <option key={q} value={q}>
                          Q{q}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="stat-year" className="text-sm font-medium">
                      Year
                    </label>
                    <input
                      id="stat-year"
                      inputMode="numeric"
                      className="flex h-9 w-24 rounded-md border border-input bg-background px-3 py-1 text-sm"
                      value={year}
                      onChange={e => setYear(Number(e.target.value) || year)}
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="stat-type" className="text-sm font-medium">
                      Return type
                    </label>
                    <select
                      id="stat-type"
                      className="flex h-9 rounded-md border border-input bg-background px-3 py-1 text-sm"
                      value={returnType}
                      onChange={e =>
                        setReturnType(
                          e.target.value as typeof returnType
                        )
                      }
                    >
                      <option value="quarterly_returns">Quarterly returns</option>
                      <option value="annual_report">Annual report</option>
                      <option value="claims_experience">Claims experience</option>
                      <option value="solvency_report">Solvency report</option>
                      <option value="premium_register">Premium register</option>
                    </select>
                  </div>
                  <Button
                    disabled={statutory.isPending}
                    onClick={() =>
                      statutory.mutate({ quarter, year, returnType })
                    }
                  >
                    {statutory.isPending ? "Generating…" : "Generate"}
                  </Button>
                </div>
                {statutory.error && (
                  <p role="alert" className="text-sm text-destructive">
                    {statutory.error.message}
                  </p>
                )}
                {statutory.data && (
                  <pre className="text-xs bg-muted rounded-md p-3 overflow-auto max-h-96">
                    {JSON.stringify(statutory.data, null, 2)}
                  </pre>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="ndpr">
            <div className="space-y-4">
              <Card>
                <CardHeader>
                  <CardTitle>NDPR data-protection status</CardTitle>
                </CardHeader>
                <CardContent>
                  {ndprQuery.isLoading ? (
                    <p className="text-sm" aria-busy="true">Loading…</p>
                  ) : ndprQuery.error ? (
                    <p role="alert" className="text-sm text-destructive">
                      {ndprQuery.error.message}
                    </p>
                  ) : ndprQuery.data ? (
                    <div className="text-sm space-y-1">
                      {Object.entries(ndprQuery.data).map(([k, v]) => (
                        <p key={k}>
                          <span className="font-medium">{k}:</span>{" "}
                          {typeof v === "object" ? JSON.stringify(v) : String(v)}
                        </p>
                      ))}
                    </div>
                  ) : null}
                </CardContent>
              </Card>
              <Card>
                <CardHeader>
                  <CardTitle>Insurtech sandbox guidelines</CardTitle>
                </CardHeader>
                <CardContent>
                  {insurtechQuery.isLoading ? (
                    <p className="text-sm" aria-busy="true">Loading…</p>
                  ) : insurtechQuery.error ? (
                    <p role="alert" className="text-sm text-destructive">
                      {insurtechQuery.error.message}
                    </p>
                  ) : insurtechQuery.data ? (
                    <div className="text-sm space-y-1">
                      <p>
                        {insurtechQuery.data.guidelinesRef} (effective{" "}
                        {insurtechQuery.data.effectiveDate},{" "}
                        {insurtechQuery.data.regulator})
                      </p>
                      <ul className="space-y-1">
                        {insurtechQuery.data.licenseTypes.map((t, i) => (
                          <li key={i}>
                            <span className="font-medium">{t.type}</span>:{" "}
                            {t.description}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                </CardContent>
              </Card>
            </div>
          </TabsContent>
        </Tabs>
      </div>
    </DashboardLayout>
  );
}
