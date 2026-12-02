/**
 * PartnerTypePacks.tsx — /admin/partners/type-packs
 * 2026-12-02 (W19): View and edit partner type packs for all 33 A7 types.
 *
 * Real data via trpc.partnerNetworkW19.listTypePacks (protectedProcedure-gated).
 * Updates via trpc.partnerNetworkW19.updateTypePack (adminProcedure-gated).
 * Honest states: skeleton loading, error card, empty bar.
 */
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import { Skeleton } from "@/components/ui/skeleton";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { AlertTriangle } from "lucide-react";

interface PartnerTypePack {
  id: number;
  partnerType: string;
  category: string;
  displayName: string;
  requiredDocs: unknown;
  captureFields: unknown;
  defaultCommissionBps: number;
  licenseAuthorities: unknown;
  serviceCapabilities: unknown;
  onboardingNotes: string | null;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const CATEGORY_COLORS: Record<string, string> = {
  distribution: "bg-blue-100 text-blue-800",
  service: "bg-green-100 text-green-800",
  data_verification: "bg-purple-100 text-purple-800",
  reinsurance: "bg-orange-100 text-orange-800",
  institutional: "bg-pink-100 text-pink-800",
  payment: "bg-yellow-100 text-yellow-800",
  white_label: "bg-gray-100 text-gray-800",
};

function formatCommission(bps: number): string {
  return `${(bps / 100).toFixed(2)}%`;
}

function toArray(val: unknown): unknown[] {
  return Array.isArray(val) ? val : [];
}

export default function PartnerTypePacks() {
  const [selected, setSelected] = useState<PartnerTypePack | null>(null);
  const [filterCategory, setFilterCategory] = useState<string>("");
  const [editCommission, setEditCommission] = useState<string>("");
  const [editNotes, setEditNotes] = useState<string>("");
  const [editActive, setEditActive] = useState<boolean>(true);
  const [saveError, setSaveError] = useState<string | null>(null);

  const utils = trpc.useUtils();

  const listQuery = trpc.partnerNetworkW19.listTypePacks.useQuery(
    filterCategory
      ? { category: filterCategory as never, activeOnly: true, limit: 100 }
      : { activeOnly: true, limit: 100 },
    { retry: 1 }
  );

  const updateMut = trpc.partnerNetworkW19.updateTypePack.useMutation({
    onSuccess: () => {
      setSelected(null);
      setSaveError(null);
      utils.partnerNetworkW19.listTypePacks.invalidate();
    },
    onError: (err) => {
      setSaveError(err.message);
    },
  });

  const packs = (listQuery.data?.items ?? []) as PartnerTypePack[];
  const categories = Array.from(new Set(packs.map((p) => p.category)));

  const filtered = filterCategory
    ? packs.filter((p) => p.category === filterCategory)
    : packs;

  const handleSelect = (pack: PartnerTypePack) => {
    setSelected(pack);
    setEditCommission(String(pack.defaultCommissionBps));
    setEditNotes(pack.onboardingNotes ?? "");
    setEditActive(pack.active);
    setSaveError(null);
  };

  const handleSave = () => {
    if (!selected) return;
    const bps = parseInt(editCommission, 10);
    if (Number.isNaN(bps) || bps < 0 || bps > 5000) {
      setSaveError("Commission bps must be 0–5000");
      return;
    }
    setSaveError(null);
    updateMut.mutate({
      partnerType: selected.partnerType,
      defaultCommissionBps: bps,
      onboardingNotes: editNotes,
      active: editActive,
    });
  };

  if (listQuery.isLoading) {
    return (
      <div className="p-6 max-w-7xl mx-auto space-y-4">
        <h1 className="text-2xl font-bold">Partner Type Packs</h1>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-40 rounded-lg" />
          ))}
        </div>
      </div>
    );
  }

  if (listQuery.isError) {
    return (
      <div className="p-6 max-w-7xl mx-auto">
        <h1 className="text-2xl font-bold mb-4">Partner Type Packs</h1>
        <Card className="border-red-200 bg-red-50">
          <CardHeader className="flex flex-row items-center gap-2">
            <AlertTriangle className="h-5 w-5 text-red-600" />
            <CardTitle className="text-red-700">Error loading type packs</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-red-600">{listQuery.error.message}</p>
          </CardContent>
        </Card>
      </div>
    );
  }

  if (packs.length === 0) {
    return (
      <div className="p-6 max-w-7xl mx-auto">
        <h1 className="text-2xl font-bold mb-4">Partner Type Packs</h1>
        <Card>
          <CardContent className="py-8 text-center text-gray-500">
            No partner type packs found. Seed the database with migration 0118_w19_partners.sql.
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="p-6 max-w-7xl mx-auto">
      <h1 className="text-2xl font-bold mb-4">Partner Type Packs</h1>
      <p className="text-gray-600 mb-6">
        Config-driven onboarding packs for all 33 A7 partner types. View required docs,
        capture fields, commission defaults, and license authorities.
      </p>

      <div className="mb-4 flex gap-2">
        <select
          className="border rounded px-3 py-2"
          value={filterCategory}
          onChange={(e) => setFilterCategory(e.target.value)}
        >
          <option value="">All Categories</option>
          {categories.map((c: string) => (
            <option key={c} value={c}>
              {c.replace("_", " ")}
            </option>
          ))}
        </select>
        <span className="text-gray-500 self-center">{filtered.length} types</span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {filtered.map((pack: PartnerTypePack) => (
          <div
            key={pack.id}
            className="border rounded-lg p-4 cursor-pointer hover:shadow-md transition-shadow"
            onClick={() => handleSelect(pack)}
          >
            <div className="flex justify-between items-start mb-2">
              <h3 className="font-semibold text-lg">{pack.displayName}</h3>
              <span
                className={`text-xs px-2 py-1 rounded ${CATEGORY_COLORS[pack.category] ?? "bg-gray-100"}`}
              >
                {pack.category.replace("_", " ")}
              </span>
            </div>
            <div className="text-sm text-gray-600 mb-1">Type: <code>{pack.partnerType}</code></div>
            <div className="text-sm text-gray-600 mb-1">Commission: {formatCommission(pack.defaultCommissionBps)}</div>
            <div className="text-sm text-gray-600 mb-1">Docs: {toArray(pack.requiredDocs).length} required</div>
            <div className="text-sm text-gray-600 mb-1">Caps: {toArray(pack.serviceCapabilities).length} capabilities</div>
            <div className="text-sm text-gray-600">License: {toArray(pack.licenseAuthorities).join(", ")}</div>
            {!pack.active && (
              <span className="inline-block mt-2 text-xs bg-red-100 text-red-800 px-2 py-1 rounded">
                Inactive
              </span>
            )}
          </div>
        ))}
      </div>

      {selected && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center p-4">
          <div className="bg-white rounded-lg p-6 max-w-lg w-full max-h-[90vh] overflow-y-auto">
            <h2 className="text-xl font-bold mb-4">Edit: {selected.displayName}</h2>
            {saveError && <div className="text-red-600 mb-3 text-sm">{saveError}</div>}

            <div className="mb-4">
              <label className="block text-sm font-medium mb-1">Default Commission (bps)</label>
              <input
                type="number"
                className="border rounded px-3 py-2 w-full"
                value={editCommission}
                onChange={(e) => setEditCommission(e.target.value)}
                min={0}
                max={5000}
              />
              <div className="text-xs text-gray-500 mt-1">
                {formatCommission(parseInt(editCommission || "0", 10))}
              </div>
            </div>

            <div className="mb-4">
              <label className="block text-sm font-medium mb-1">Onboarding Notes</label>
              <textarea
                className="border rounded px-3 py-2 w-full h-24"
                value={editNotes}
                onChange={(e) => setEditNotes(e.target.value)}
              />
            </div>

            <div className="mb-4 flex items-center gap-2">
              <input
                type="checkbox"
                id="active"
                checked={editActive}
                onChange={(e) => setEditActive(e.target.checked)}
              />
              <label htmlFor="active" className="text-sm">Active</label>
            </div>

            <div className="mb-4">
              <h4 className="font-medium text-sm mb-2">Required Documents</h4>
              <ul className="text-sm text-gray-600 space-y-1">
                {toArray(selected.requiredDocs).map((doc: unknown, i: number) => (
                  <li key={i}>
                    {(doc as { docType: string; description: string; mandatory: boolean }).docType}: {(doc as { docType: string; description: string; mandatory: boolean }).description} {(doc as { docType: string; description: string; mandatory: boolean }).mandatory && "(required)"}
                  </li>
                ))}
              </ul>
            </div>

            <div className="mb-4">
              <h4 className="font-medium text-sm mb-2">Capture Fields</h4>
              <ul className="text-sm text-gray-600 space-y-1">
                {toArray(selected.captureFields).map((f: unknown, i: number) => (
                  <li key={i}>
                    {(f as { field: string; type: string; mandatory: boolean }).field} ({(f as { field: string; type: string; mandatory: boolean }).type}) {(f as { field: string; type: string; mandatory: boolean }).mandatory && "(required)"}
                  </li>
                ))}
              </ul>
            </div>

            <div className="mb-4">
              <h4 className="font-medium text-sm mb-2">Service Capabilities</h4>
              <div className="flex flex-wrap gap-1">
                {toArray(selected.serviceCapabilities).map((cap: unknown) => (
                  <span key={String(cap)} className="text-xs bg-gray-100 px-2 py-1 rounded">
                    {String(cap)}
                  </span>
                ))}
              </div>
            </div>

            <div className="flex gap-2 justify-end">
              <button
                className="px-4 py-2 border rounded hover:bg-gray-50"
                onClick={() => setSelected(null)}
              >
                Cancel
              </button>
              <button
                className="px-4 py-2 bg-blue-600 text-white rounded hover:bg-blue-700 disabled:opacity-50"
                onClick={handleSave}
                disabled={updateMut.isPending}
              >
                {updateMut.isPending ? "Saving..." : "Save"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
