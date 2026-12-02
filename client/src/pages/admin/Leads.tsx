/**
 * Leads.tsx — W16 PUBLIC LLM ADVISOR admin page (2026-12-02 W16)
 *
 * Admin-only lead list: filter by product_interest / source, CSV export.
 * Pattern: pages/admin/ExpertInbox.tsx quality bar.
 */
import { useState, useMemo } from "react";
import { trpc } from "@/lib/trpc";
import DashboardLayout from "@/components/DashboardLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";

function fmtDate(d: string | Date | null) {
  return d ? new Date(d).toLocaleDateString("en-NG") : "—";
}

function downloadCsv(filename: string, rows: string[][]) {
  const csv = rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

export default function LeadsPage() {
  const [productFilter, setProductFilter] = useState("");
  const [sourceFilter, setSourceFilter] = useState<"all" | "advisor" | "estimate" | "landing">("all");

  // Use the publicAdvisor router's list endpoint (will be admin-gated via middleware)
  const leadsQuery = trpc.publicAdvisor.listLeads.useQuery(
    { limit: 500, offset: 0 },
    { retry: false }
  );

  const filtered = useMemo(() => {
    const data = leadsQuery.data ?? [];
    return data.filter(l => {
      if (productFilter && !l.productInterest.toLowerCase().includes(productFilter.toLowerCase())) return false;
      if (sourceFilter !== "all" && l.source !== sourceFilter) return false;
      return true;
    });
  }, [leadsQuery.data, productFilter, sourceFilter]);

  const exportCsv = () => {
    const rows = [
      ["ID", "Name", "Phone", "Product Interest", "Source", "Locale", "Created At", "Consent"],
      ...filtered.map(l => [
        String(l.id),
        l.name,
        l.phone,
        l.productInterest,
        l.source,
        l.locale,
        fmtDate(l.createdAt),
        l.consent ? "Yes" : "No",
      ]),
    ];
    downloadCsv(`leads_export_${new Date().toISOString().slice(0, 10)}.csv`, rows);
  };

  const sourceColors: Record<string, string> = {
    advisor: "bg-blue-500",
    estimate: "bg-emerald-500",
    landing: "bg-amber-500",
  };

  return (
    <DashboardLayout>
      <div className="space-y-4 p-4">
        <div className="flex items-center justify-between">
          <h1 className="text-2xl font-bold">Lead Capture</h1>
          <Button size="sm" onClick={exportCsv} disabled={filtered.length === 0}>
            Export CSV
          </Button>
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Filters</CardTitle>
          </CardHeader>
          <CardContent className="flex gap-4 flex-wrap">
            <Input
              placeholder="Filter by product interest"
              value={productFilter}
              onChange={e => setProductFilter(e.target.value)}
              className="w-64 text-sm"
            />
            <select
              value={sourceFilter}
              onChange={e => setSourceFilter(e.target.value as typeof sourceFilter)}
              className="border rounded px-3 py-2 text-sm bg-background"
            >
              <option value="all">All sources</option>
              <option value="advisor">Advisor</option>
              <option value="estimate">Estimate</option>
              <option value="landing">Landing</option>
            </select>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-muted">
                  <tr>
                    <th className="text-left px-4 py-2 font-medium">ID</th>
                    <th className="text-left px-4 py-2 font-medium">Name</th>
                    <th className="text-left px-4 py-2 font-medium">Phone</th>
                    <th className="text-left px-4 py-2 font-medium">Product</th>
                    <th className="text-left px-4 py-2 font-medium">Source</th>
                    <th className="text-left px-4 py-2 font-medium">Locale</th>
                    <th className="text-left px-4 py-2 font-medium">Created</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.length === 0 && (
                    <tr>
                      <td colSpan={7} className="px-4 py-8 text-center text-muted-foreground">
                        No leads match the current filters.
                      </td>
                    </tr>
                  )}
                  {filtered.map(l => (
                    <tr key={l.id} className="border-t hover:bg-muted/50">
                      <td className="px-4 py-2">{l.id}</td>
                      <td className="px-4 py-2">{l.name}</td>
                      <td className="px-4 py-2 font-mono text-xs">{l.phone}</td>
                      <td className="px-4 py-2">{l.productInterest}</td>
                      <td className="px-4 py-2">
                        <Badge className={`${sourceColors[l.source] ?? "bg-slate-500"} text-white text-[10px]`}>
                          {l.source}
                        </Badge>
                      </td>
                      <td className="px-4 py-2 uppercase text-xs">{l.locale}</td>
                      <td className="px-4 py-2 text-xs">{fmtDate(l.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardContent>
        </Card>
      </div>
    </DashboardLayout>
  );
}
