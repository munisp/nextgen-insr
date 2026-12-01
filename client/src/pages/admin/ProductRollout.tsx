/**
 * ProductRollout.tsx — W10-A (2026-12-01) admin pipeline board.
 *
 * Products by rollout state, checklist evidence, pilot metrics,
 * state-transition actions with confirm dialogs.
 * Pattern: pages/actuary/Dashboard.tsx quality bar.
 */
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import DashboardLayout from "@/components/DashboardLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

const stateColors: Record<string, string> = {
  draft: "bg-slate-500",
  filing: "bg-amber-500",
  pilot: "bg-blue-500",
  active: "bg-emerald-500",
  suspended: "bg-rose-500",
  retired: "bg-zinc-500",
};

export default function ProductRollout() {
  const [selectedProductId, setSelectedProductId] = useState<number | null>(null);
  const [reason, setReason] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<string | null>(null);

  const list = trpc.productRollout.list.useQuery({ limit: 50, offset: 0 });
  const detail = trpc.productRollout.getByProductId.useQuery(
    { productId: selectedProductId! },
    { enabled: selectedProductId != null }
  );
  const metrics = trpc.productRollout.pilotMetrics.useQuery(
    { productId: selectedProductId! },
    { enabled: selectedProductId != null }
  );

  const utils = trpc.useContext();

  const mutate = (action: string, mutateFn: () => void) => {
    setPendingAction(action);
    setConfirmOpen(true);
  };

  const doMutate = async () => {
    setConfirmOpen(false);
    setOutcome(null);
    if (!selectedProductId || !pendingAction) return;
    try {
      switch (pendingAction) {
        case "submitForFiling":
          await utils.client.productRollout.submitForFiling.mutate({ productId: selectedProductId, reason });
          break;
        case "approvePilot":
          await utils.client.productRollout.approvePilot.mutate({ productId: selectedProductId, reason });
          break;
        case "suspend":
          await utils.client.productRollout.suspend.mutate({ productId: selectedProductId, reason });
          break;
        case "retire":
          await utils.client.productRollout.retire.mutate({ productId: selectedProductId, reason });
          break;
      }
      setOutcome(`${pendingAction} succeeded.`);
      await list.refetch();
      await detail.refetch();
      await metrics.refetch();
    } catch (e: unknown) {
      setOutcome(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <DashboardLayout>
      <div className="p-6 space-y-6">
        <div>
          <h1 className="text-2xl font-bold">Product Rollout Governance</h1>
          <p className="text-muted-foreground">
            Pipeline board — products by rollout state
          </p>
        </div>

        {outcome && (
          <p role="status" className="text-sm font-medium">
            {outcome}
          </p>
        )}

        {list.isLoading ? (
          <div className="space-y-2" aria-busy="true">
            {[0, 1, 2].map(i => (
              <div key={i} className="h-16 rounded bg-muted animate-pulse" />
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {list.data?.map(row => (
              <Card
                key={row.state.id}
                className={`cursor-pointer border-l-4 ${selectedProductId === row.state.productId ? "border-l-primary" : "border-l-transparent"}`}
                onClick={() => { setSelectedProductId(row.state.productId); setOutcome(null); }}
              >
                <CardHeader className="pb-2">
                  <CardTitle className="text-base flex items-center gap-2">
                    {row.product.name}
                    <Badge className={stateColors[row.state.state] ?? "bg-gray-500"}>
                      {row.state.state}
                    </Badge>
                  </CardTitle>
                </CardHeader>
                <CardContent className="text-sm space-y-1">
                  <p>Code: {row.product.productCode}</p>
                  <p>Type: {row.product.coverageType}</p>
                  {row.state.pilotMaxPolicies != null && (
                    <p>Pilot cap: {row.state.pilotMaxPolicies} policies</p>
                  )}
                </CardContent>
              </Card>
            ))}
          </div>
        )}

        {selectedProductId && detail.data && (
          <div className="space-y-4">
            <Card>
              <CardHeader>
                <CardTitle>
                  {detail.data.state.state} — {detail.data.checklist.filter(c => c.satisfied).length}/{detail.data.checklist.length} checklist items
                </CardTitle>
              </CardHeader>
              <CardContent className="text-sm space-y-2">
                {detail.data.checklist.map(item => (
                  <div key={item.itemKey} className="flex items-center justify-between border-b py-1">
                    <div>
                      <p className={item.satisfied ? "text-emerald-700" : "text-muted-foreground"}>
                        {item.label}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        Required for: {item.requiredForStates}
                      </p>
                    </div>
                    {item.satisfied ? (
                      <Badge variant="outline">{item.evidenceRef}</Badge>
                    ) : (
                      <Badge variant="secondary">pending</Badge>
                    )}
                  </div>
                ))}
              </CardContent>
            </Card>

            {metrics.data && (
              <Card>
                <CardHeader>
                  <CardTitle>Pilot Metrics</CardTitle>
                </CardHeader>
                <CardContent className="text-sm space-y-1">
                  <p>Bound policies: {metrics.data.boundPolicyCount} / {metrics.data.pilotMaxPolicies ?? "∞"}</p>
                  <p>Total sum insured: ₦{(metrics.data.boundTotalSumInsuredKobo / 100).toLocaleString()}</p>
                </CardContent>
              </Card>
            )}

            <div className="flex flex-wrap gap-2">
              <Textarea
                placeholder="Reason for state transition (required, ≥5 chars)"
                value={reason}
                onChange={e => setReason(e.target.value)}
                className="w-full"
              />
              {detail.data.state.state === "draft" && (
                <Button onClick={() => mutate("submitForFiling", () => {})}>Submit for Filing</Button>
              )}
              {detail.data.state.state === "filing" && (
                <Button onClick={() => mutate("approvePilot", () => {})}>Approve Pilot</Button>
              )}
              {(detail.data.state.state === "filing" || detail.data.state.state === "pilot" || detail.data.state.state === "active") && (
                <Button variant="destructive" onClick={() => mutate("suspend", () => {})}>Suspend</Button>
              )}
              {(detail.data.state.state === "active" || detail.data.state.state === "suspended") && (
                <Button variant="destructive" onClick={() => mutate("retire", () => {})}>Retire</Button>
              )}
            </div>
          </div>
        )}
      </div>

      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Confirm {pendingAction}</DialogTitle>
          </DialogHeader>
          <p className="text-sm">Reason: {reason}</p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmOpen(false)}>Cancel</Button>
            <Button onClick={doMutate}>Confirm</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </DashboardLayout>
  );
}
