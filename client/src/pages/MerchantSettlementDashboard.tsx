import { useState } from "react";
import DashboardLayout from "@/components/DashboardLayout";
import { trpc } from "@/lib/trpc";
import { Loader2, RefreshCw, Download, Search, Filter } from "lucide-react";
import { toast } from "sonner";

export default function MerchantSettlementDashboard() {
  // 2026-11-28 (C3 port fix): root's merchantSettlementDashboard.getStats
  // deliberately throws NOT_IMPLEMENTED ("no merchant-settlement store is
  // delivered"). The ported page previously read phantom fields off the
  // never-typed result and rendered FABRICATED activity rows — both
  // forbidden phantom-data patterns. It now surfaces the real proc state:
  // loading, the truthful NOT_IMPLEMENTED error, or (should the store ever
  // be delivered) the stats cards.
  const {
    data: stats,
    isLoading,
    error,
    refetch,
  } = trpc.merchantSettlementDashboard.getStats.useQuery(undefined, {
    retry: false,
  });
  const [searchTerm, setSearchTerm] = useState("");

  return (
    <DashboardLayout>
      <div className="p-6 space-y-6 min-h-screen bg-gray-950 text-white">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-bold">Merchant Settlement</h1>
            <p className="text-gray-400 text-sm mt-1">
              T+0/T+1 settlement tracking and merchant payment processing
            </p>
          </div>
          <div className="flex items-center gap-2">
            <div className="relative">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-500" />
              <input
                type="text"
                placeholder="Search..."
                value={searchTerm}
                onChange={e => setSearchTerm(e.target.value)}
                className="pl-9 pr-4 py-2 bg-gray-800 border border-gray-700 rounded-lg text-sm text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-blue-500/50 w-64"
              />
            </div>
            <button
              onClick={() => {
                refetch();
                toast.success("Data refreshed");
              }}
              className="flex items-center gap-2 px-3 py-2 bg-gray-800 border border-gray-700 rounded-lg text-sm hover:bg-gray-700 transition-colors"
            >
              <RefreshCw className="w-4 h-4" /> Refresh
            </button>
            <button className="flex items-center gap-2 px-3 py-2 bg-gray-800 border border-gray-700 rounded-lg text-sm hover:bg-gray-700 transition-colors">
              <Download className="w-4 h-4" /> Export
            </button>
          </div>
        </div>

        {isLoading ? (
          <div className="flex items-center justify-center py-20">
            <Loader2 className="w-8 h-8 animate-spin text-blue-500" />
            <span className="ml-3 text-gray-400">
              Loading dashboard data...
            </span>
          </div>
        ) : error ? (
          <div className="bg-gray-800/30 border border-gray-700 rounded-lg p-6">
            <h2 className="text-lg font-semibold mb-2">
              Settlement statistics unavailable
            </h2>
            <p className="text-gray-400 text-sm">{error.message}</p>
            <p className="text-gray-500 text-xs mt-2">
              No fabricated figures are shown. When a merchant-settlement
              store is delivered, this dashboard will render its real stats.
            </p>
          </div>
        ) : stats ? (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            {Object.entries(stats as Record<string, unknown>).map(
              ([key, value]) => (
                <div
                  key={key}
                  className="bg-gray-800/50 border border-gray-700 rounded-lg p-4"
                >
                  <p className="text-xs text-gray-400 mb-1 capitalize">
                    {key.replace(/([A-Z])/g, " $1").trim()}
                  </p>
                  <p className="text-xl font-bold text-blue-400">
                    {String(value ?? "—")}
                  </p>
                </div>
              )
            )}
          </div>
        ) : (
          <div className="bg-gray-800/30 border border-gray-700 rounded-lg p-6">
            <h2 className="text-lg font-semibold mb-2">No settlement data</h2>
            <p className="text-gray-400 text-sm">
              The settlement store returned no records.
            </p>
          </div>
        )}

        <div className="bg-gray-800/30 border border-gray-700 rounded-lg p-6">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-lg font-semibold">Recent Activity</h2>
            <button className="flex items-center gap-1 text-sm text-blue-400 hover:text-blue-300">
              <Filter className="w-4 h-4" /> Filter
            </button>
          </div>
          <p className="text-gray-500 text-sm">
            No settlement activity is delivered by the backend yet — no
            synthetic records are shown.
          </p>
        </div>
      </div>
    </DashboardLayout>
  );
}
