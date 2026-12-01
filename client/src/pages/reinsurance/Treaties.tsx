/**
 * reinsurance/Treaties.tsx — /reinsurance/treaties (2026-12-01, W9-B item 2).
 * Reinsurance treaty CRUD over the REAL reinsurance router.
 * Pattern: DynamicPricingPage.tsx (DashboardLayout + shadcn + Tabs +
 * skeleton/error/empty).
 */
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import DashboardLayout from "@/components/DashboardLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";

const fmtDate = (d: unknown) =>
  d ? new Date(d as string).toLocaleDateString("en-NG") : "—";

export default function ReinsuranceTreaties() {
  const [open, setOpen] = useState(false);
  const [editId, setEditId] = useState<number | null>(null);
  const [form, setForm] = useState({
    reinsurerName: "",
    treatyType: "quota_share" as "quota_share" | "surplus" | "xlol" | "facultative",
    cessionPct: "",
    cessionLimitKobo: "",
    effectiveFrom: "",
    effectiveTo: "",
  });

  const list = trpc.reinsurance.listTreaties.useQuery({ limit: 100 });
  const create = trpc.reinsurance.createTreaty.useMutation({
    onSuccess: () => {
      setOpen(false);
      resetForm();
      void list.refetch();
    },
  });
  const update = trpc.reinsurance.updateTreaty.useMutation({
    onSuccess: () => {
      setEditId(null);
      resetForm();
      void list.refetch();
    },
  });

  const resetForm = () =>
    setForm({
      reinsurerName: "",
      treatyType: "quota_share",
      cessionPct: "",
      cessionLimitKobo: "",
      effectiveFrom: "",
      effectiveTo: "",
    });

  const submit = () => {
    const payload = {
      reinsurerName: form.reinsurerName,
      treatyType: form.treatyType,
      cessionPct: Number(form.cessionPct),
      cessionLimitKobo: form.cessionLimitKobo ? Number(form.cessionLimitKobo) : undefined,
      effectiveFrom: form.effectiveFrom,
      effectiveTo: form.effectiveTo || undefined,
    };
    if (editId != null) {
      update.mutate({ id: editId, ...payload });
    } else {
      create.mutate(payload);
    }
  };

  const startEdit = (t: {
    id: number;
    reinsurerName: string;
    treatyType: string;
    cessionPct: string | number;
    cessionLimitKobo: number | null;
    effectiveFrom: string | Date;
    effectiveTo: string | Date | null;
    status: string;
  }) => {
    setEditId(t.id);
    setForm({
      reinsurerName: t.reinsurerName,
      treatyType: t.treatyType as typeof form.treatyType,
      cessionPct: String(t.cessionPct),
      cessionLimitKobo: t.cessionLimitKobo != null ? String(t.cessionLimitKobo) : "",
      effectiveFrom:
        typeof t.effectiveFrom === "string"
          ? t.effectiveFrom
          : t.effectiveFrom.toISOString().slice(0, 10),
      effectiveTo:
        t.effectiveTo != null
          ? typeof t.effectiveTo === "string"
            ? t.effectiveTo
            : t.effectiveTo.toISOString().slice(0, 10)
          : "",
    });
    setOpen(true);
  };

  return (
    <DashboardLayout>
      <div className="p-6 space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-bold">Reinsurance Treaties</h1>
            <p className="text-muted-foreground">
              Treaty configuration — cession %, limits, effective dates
            </p>
          </div>
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
              <Button onClick={() => { setEditId(null); resetForm(); }}>
                New treaty
              </Button>
            </DialogTrigger>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>{editId != null ? "Edit treaty" : "New treaty"}</DialogTitle>
              </DialogHeader>
              <div className="space-y-3 text-sm">
                <div className="space-y-1">
                  <label className="font-medium">Reinsurer name</label>
                  <input
                    className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
                    value={form.reinsurerName}
                    onChange={(e) => setForm({ ...form, reinsurerName: e.target.value })}
                  />
                </div>
                <div className="space-y-1">
                  <label className="font-medium">Treaty type</label>
                  <select
                    className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
                    value={form.treatyType}
                    onChange={(e) =>
                      setForm({ ...form, treatyType: e.target.value as typeof form.treatyType })
                    }
                  >
                    <option value="quota_share">Quota share</option>
                    <option value="surplus">Surplus</option>
                    <option value="xlol">XoL</option>
                    <option value="facultative">Facultative</option>
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="font-medium">Cession %</label>
                    <input
                      inputMode="decimal"
                      className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
                      value={form.cessionPct}
                      onChange={(e) => setForm({ ...form, cessionPct: e.target.value })}
                      placeholder="0–100"
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="font-medium">Limit (₦, kobo)</label>
                    <input
                      inputMode="numeric"
                      className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
                      value={form.cessionLimitKobo}
                      onChange={(e) =>
                        setForm({ ...form, cessionLimitKobo: e.target.value })
                      }
                      placeholder="optional"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label className="font-medium">Effective from</label>
                    <input
                      type="date"
                      className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
                      value={form.effectiveFrom}
                      onChange={(e) => setForm({ ...form, effectiveFrom: e.target.value })}
                    />
                  </div>
                  <div className="space-y-1">
                    <label className="font-medium">Effective to</label>
                    <input
                      type="date"
                      className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm"
                      value={form.effectiveTo}
                      onChange={(e) => setForm({ ...form, effectiveTo: e.target.value })}
                    />
                  </div>
                </div>
                <Button
                  disabled={create.isPending || update.isPending}
                  onClick={submit}
                >
                  {create.isPending || update.isPending ? "Saving…" : "Save"}
                </Button>
                {(create.error || update.error) && (
                  <p role="alert" className="text-sm text-destructive">
                    {create.error?.message ?? update.error?.message}
                  </p>
                )}
              </div>
            </DialogContent>
          </Dialog>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>Treaties ({list.data?.total ?? 0})</CardTitle>
          </CardHeader>
          <CardContent>
            {list.isLoading ? (
              <div className="space-y-2" aria-busy="true">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="h-10 rounded bg-muted animate-pulse" />
                ))}
              </div>
            ) : list.error ? (
              <p role="alert" className="text-sm text-destructive">
                {list.error.message}
              </p>
            ) : (list.data?.treaties.length ?? 0) === 0 ? (
              <p className="text-sm text-muted-foreground">
                No treaties on file — create one to start ceding risk.
              </p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Reinsurer</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Cession %</TableHead>
                    <TableHead>Limit (₦)</TableHead>
                    <TableHead>Effective</TableHead>
                    <TableHead>Status</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {list.data!.treaties.map((t: { id: number; reinsurerName: string; treatyType: string; cessionPct: string | number; cessionLimitKobo: number | null; effectiveFrom: string | Date; effectiveTo: string | Date | null; status: string }) => (
                    <TableRow key={t.id} className="cursor-pointer" onClick={() => startEdit(t)}>
                      <TableCell className="font-medium">{t.reinsurerName}</TableCell>
                      <TableCell>{t.treatyType}</TableCell>
                      <TableCell>{t.cessionPct}%</TableCell>
                      <TableCell>
                        {t.cessionLimitKobo != null
                          ? `₦${Number(t.cessionLimitKobo).toLocaleString()}`
                          : "—"}
                      </TableCell>
                      <TableCell>
                        {fmtDate(t.effectiveFrom)} → {fmtDate(t.effectiveTo)}
                      </TableCell>
                      <TableCell>
                        <Badge variant={t.status === "active" ? "default" : "secondary"}>
                          {t.status}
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
