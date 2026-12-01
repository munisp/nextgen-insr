/**
 * PartnerDirectory.tsx — /admin/partners
 * 2026-12-01 (W10-B): Filterable partner registry table.
 *
 * Real data via trpc.partnerNetwork.list (adminProcedure-gated).
 * Honest states: skeleton loading, error card, empty bar.
 */
import { useState } from "react";
import { Link } from "wouter";
import { trpc } from "@/lib/trpc";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Skeleton } from "@/components/ui/skeleton";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { AlertTriangle, Search, Building2 } from "lucide-react";

const TYPE_OPTIONS = ["", "hospital", "laboratory", "pharmacy", "repair_shop", "towing", "surveyor"];
const STATUS_OPTIONS = ["", "pending", "vetting", "approved", "active", "suspended", "terminated"];

function statusColor(status: string) {
  switch (status) {
    case "active": return "default";
    case "approved": return "secondary";
    case "pending": return "outline";
    case "vetting": return "outline";
    case "suspended": return "destructive";
    case "terminated": return "destructive";
    default: return "outline";
  }
}

export default function PartnerDirectory() {
  const [type, setType] = useState("");
  const [status, setStatus] = useState("");
  const [state, setState] = useState("");

  const query = trpc.partnerNetwork.list.useQuery(
    {
      type: (type as any) || undefined,
      status: (status as any) || undefined,
      state: state || undefined,
      limit: 50,
      offset: 0,
    },
    {}
  );

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <Building2 className="h-6 w-6" /> Partner Directory
          </h1>
          <p className="text-sm text-muted-foreground">
            Filterable registry of hospitals, laboratories, pharmacies, repair shops, towing and surveyors.
          </p>
        </div>
        <Link href="/admin/partners/vetting">
          <Button variant="outline">Vetting Queue</Button>
        </Link>
      </div>

      <div className="flex flex-wrap gap-3 items-center">
        <select
          aria-label="Filter by partner type"
          className="border rounded px-2 py-1 text-sm"
          value={type}
          onChange={(e) => setType(e.target.value)}
        >
          {TYPE_OPTIONS.map((t) => (
            <option key={t} value={t}>{t || "All types"}</option>
          ))}
        </select>
        <select
          aria-label="Filter by status"
          className="border rounded px-2 py-1 text-sm"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          {STATUS_OPTIONS.map((s) => (
            <option key={s} value={s}>{s || "All statuses"}</option>
          ))}
        </select>
        <div className="flex items-center gap-1">
          <Search className="h-4 w-4 text-muted-foreground" />
          <Input
            placeholder="State filter"
            className="w-40 h-8 text-sm"
            value={state}
            onChange={(e) => setState(e.target.value)}
          />
        </div>
      </div>

      {query.isLoading && (
        <div className="space-y-2">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-full" />
        </div>
      )}

      {query.error && (
        <Card className="border-destructive/40">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-destructive text-base">
              <AlertTriangle className="h-5 w-5" /> Unable to load partners
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-muted-foreground">{query.error.message}</p>
          </CardContent>
        </Card>
      )}

      {query.data && (
        <>
          <p className="text-sm text-muted-foreground">
            Showing {query.data.items.length} of {query.data.total} partners
          </p>
          {query.data.items.length === 0 ? (
            <div className="text-center py-10 text-muted-foreground text-sm border rounded">
              No partners match the current filters.
            </div>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>ID</TableHead>
                  <TableHead>Legal Name</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>License</TableHead>
                  <TableHead>State / LGA</TableHead>
                  <TableHead>Created</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {query.data.items.map((p: any) => (
                  <TableRow key={p.id} className="hover:bg-muted/40">
                    <TableCell>
                      <Link href={`/admin/partners/${p.id}`} className="text-blue-600 underline">
                        {p.id}
                      </Link>
                    </TableCell>
                    <TableCell className="font-medium">{p.legalName}</TableCell>
                    <TableCell>{p.type}</TableCell>
                    <TableCell>
                      <Badge variant={statusColor(p.status) as any}>{p.status}</Badge>
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {p.licenseNumber}
                      <br />
                      {p.licenseAuthority}
                    </TableCell>
                    <TableCell className="text-xs">
                      {p.state} / {p.lga}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {p.createdAt ? new Date(p.createdAt).toLocaleDateString() : "—"}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </>
      )}
    </div>
  );
}
