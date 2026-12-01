/**
 * reinsurance/Cessions.tsx — /reinsurance/cessions (2026-12-01, W9-B item 2).
 * Reinsurance cession viewer + creator over the REAL reinsurance router.
 * Pattern: DynamicPricingPage.tsx (DashboardLayout + shadcn + skeleton/error/empty).
 * Live ceded/retained preview uses the SAME floor-ceded/exact-complement
 * formula the server uses — server remains authoritative.
 */
import { useState, useMemo } from "react";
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

function floorCeded(premiumKobo: number, pct: number): number {
  return Math.floor((premiumKobo * pct) / 100);
}
function exactRetained(premiumKobo: number, cededKobo: number): number {
  return premiumKobo - cededKobo;
}

export default function ReinsuranceCessions() {
  const [treatyId, setTreatyId] = useState<string>("");
  const [policyId, setPolicyId] = useState("");
  const [premiumKobo, setPremiumKobo] = useState("");
  const [createError, setCreateError] = useState<string | null>(null);

  const treaties = trpc.reinsurance.listTreaties.useQuery({ status: "active", limit: 100 });
  const cessions = trpc.reinsurance.listCessions.useQuery(
    treatyId ? { treatyId: Number(treatyId), limit: 100 } : { limit: 100 }
  );
  const summary = trpc.reinsurance.summary.useQuery(
    { treatyId: Number(treatyId) },
    { enabled: !!treatyId }
  );
  const create = trpc.reinsurance.createCession.useMutation({
    onSuccess: () => {
      setCreateError(null);
      setPolicyId("");
      setPremiumKobo("");
      void cessions.refetch();
      void summary.refetch();
    },
    onError: (e: { message: string }) => setCreateError(e.message),
  });

  const selectedTreaty = useMemo(() => {
    return treaties.data?.treaties.find((t: { id: number }) => String(t.id) === treatyId);
  }, [treaties.data, treatyId]);

  const premiumNum = Number(premiumKobo);
  const previewCeded =
    selectedTreaty && Number.isFinite(premiumNum) && premiumNum >= 0
      ? floorCeded(premiumNum, Number(selectedTreaty.cessionPct))
      : 0;
  const previewRetained =
    selectedTreaty && Number.isFinite(premiumNum) && premiumNum >= 0
      ? exactRetained(premiumNum, previewCeded)
      : 0;
  const cappedCeded =
    selectedTreaty?.cessionLimitKobo != null && previewCeded > Number(selectedTreaty.cessionLimitKobo)
      ? Number(selectedTreaty.cessionLimitKobo)
      : previewCeded;
  const finalRetained =
    selectedTreaty && Number.isFinite(premiumNum) && premiumNum >= 0
      ? exactRetained(premiumNum, cappedCeded)
      : 0;

  const submit = () => {
    if (!treatyId || !policyId || !Number.isFinite(premiumNum) || premiumNum < 0) {
      setCreateError("All fields are required.");
      return;
    }
    setCreateError(null);
    create.mutate({ treatyId: Number(treatyId), policyId: Number(policyId), premiumKobo: premiumNum });
  };

  return (
    <DashboardLayout>
      <div className="p-6 space-y-6">
        <div>
          <h1 className="text-2xl font-bold">Reinsurance Cessions</h1>
          <p className="text-muted-foreground">
            Ceded and retained premium per treaty — exact-kobo math
          </p>
        </div>

        {/* Create form */}
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Record cession</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex flex-wrap gap-3 items-end">
              <div className="space-y-1">
                <label className="text-sm font-medium">Treaty</label>
                <Select value={treatyId} onValueChange={setTreatyId}>
                  <SelectTrigger className="w-56">
                    <SelectValue placeholder="Select treaty…" />
                  </SelectTrigger>
                  <SelectContent>
                    {(treaties.data?.treaties ?? []).map((t: { id: number; reinsurerName: string; cessionPct: string | number }) => (
                      <SelectItem key={t.id} value={String(t.id)}>
                        {t.reinsurerName} ({t.cessionPct}%)
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <label className="text-sm font-medium">Policy ID</label>
                <input
                  inputMode="numeric"
                  className="flex h-9 w-32 rounded-md border border-input bg-background px-3 py-1 text-sm"
                  value={policyId}
                  onChange={(e) => setPolicyId(e.target.value)}
                />
              </div>
              <div className="space-y-1">
                <label className="text-sm font-medium">Premium (kobo)</label>
                <input
                  inputMode="numeric"
                  className="flex h-9 w-40 rounded-md border border-input bg-background px-3 py-1 text-sm"
                  value={premiumKobo}
                  onChange={(e) => setPremiumKobo(e.target.value)}
                  placeholder="e.g. 1850000"
                />
              </div>
              <Button disabled={create.isPending} onClick={submit}>
                {create.isPending ? "Recording…" : "Record cession"}
              </Button>
            </div>
            {selectedTreaty && Number.isFinite(premiumNum) && premiumNum >= 0 && (
              <div className="text-sm space-y-1 p-3 rounded bg-muted">
                <p className="font-medium">Preview (same formula as server):</p>
                <p>
                  Ceded: ₦{cappedCeded.toLocaleString()} (
                  {selectedTreaty.cessionLimitKobo != null && previewCeded > Number(selectedTreaty.cessionLimitKobo)
                    ? `capped at limit ₦${Number(selectedTreaty.cessionLimitKobo).toLocaleString()}`
                    : `${selectedTreaty.cessionPct}% of premium`}
                  )
                </p>
                <p>Retained: ₦{finalRetained.toLocaleString()}</p>
                <p className="text-muted-foreground">
                  Invariant: {cappedCeded} + {finalRetained} = {premiumNum}
                </p>
              </div>
            )}
            {createError && (
              <p role="alert" className="text-sm text-destructive">
                {createError}
              </p>
            )}
          </CardContent>
        </Card>

        {/* Summary */}
        {summary.data && (
          <Card>
            <CardHeader>
              <CardTitle className="text-base">
                Summary — {summary.data.reinsurerName}
              </CardTitle>
            </CardHeader>
            <CardContent className="text-sm space-y-1">
              <p>Premium: ₦{summary.data.totalPremiumKobo.toLocaleString()}</p>
              <p>Ceded: ₦{summary.data.totalCededKobo.toLocaleString()}</p>
              <p>Retained: ₦{summary.data.totalRetainedKobo.toLocaleString()}</p>
              <p>Active cessions: {summary.data.activeCessions}</p>
            </CardContent>
          </Card>
        )}

        {/* Table */}
        <Card>
          <CardHeader>
            <CardTitle>Cessions ({cessions.data?.total ?? 0})</CardTitle>
          </CardHeader>
          <CardContent>
            {cessions.isLoading ? (
              <div className="space-y-2" aria-busy="true">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="h-10 rounded bg-muted animate-pulse" />
                ))}
              </div>
            ) : cessions.error ? (
              <p role="alert" className="text-sm text-destructive">
                {cessions.error.message}
              </p>
            ) : (cessions.data?.cessions.length ?? 0) === 0 ? (
              <p className="text-sm text-muted-foreground">
                No cessions recorded yet — record one above.
              </p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Policy</TableHead>
                    <TableHead>Premium (₦)</TableHead>
                    <TableHead>Ceded (₦)</TableHead>
                    <TableHead>Retained (₦)</TableHead>
                    <TableHead>Status</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {cessions.data!.cessions.map((c: { id: number; policyId: number; premiumKobo: number; cededKobo: number; retainedKobo: number; status: string }) => (
                    <TableRow key={c.id}>
                      <TableCell>#{c.policyId}</TableCell>
                      <TableCell>₦{Number(c.premiumKobo).toLocaleString()}</TableCell>
                      <TableCell>₦{Number(c.cededKobo).toLocaleString()}</TableCell>
                      <TableCell>₦{Number(c.retainedKobo).toLocaleString()}</TableCell>
                      <TableCell>
                        <Badge variant={c.status === "active" ? "default" : "secondary"}>
                          {c.status}
                        </Badge>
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
