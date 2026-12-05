/**
 * GivebackPoolPage.tsx — 2026-12-05 (W48): admin view of the community
 * giveback pool wired to communityGiveback.givebackPool (W45). All figures
 * come from the REAL books (premiums paid, claims processed, reserves held);
 * no fabricated numbers. Amounts are stored in kobo — displayed in naira.
 */
import { trpc } from "@/lib/trpc";

function nairaFromKobo(k: number): string {
  return `₦${Math.round(k / 100).toLocaleString("en-NG")}`;
}

export default function GivebackPoolPage() {
  const { data, isLoading, error } = trpc.communityGiveback.givebackPool.useQuery(
    {},
    { retry: false }
  );

  if (isLoading) return <div className="p-8 text-center">Computing pool from the books...</div>;
  if (error)
    return (
      <div className="p-8 text-center text-red-600">{error.message ?? "Pool unavailable."}</div>
    );
  if (!data) return null;

  const cards: Array<{ label: string; value: string }> = [
    { label: "Premiums collected", value: nairaFromKobo(data.premiumsCollectedKobo) },
    { label: "Claims paid", value: nairaFromKobo(data.claimsPaidKobo) },
    { label: "Reserves held", value: nairaFromKobo(data.reservesHeldKobo) },
    { label: "Expense allowance", value: nairaFromKobo(data.expenseAllowanceKobo) },
    {
      label: "Loss ratio",
      value:
        data.lossRatioBps == null ? "n/a (no premiums yet)" : `${(data.lossRatioBps / 100).toFixed(2)}%`,
    },
    { label: "Expense ratio (config)", value: `${(data.expenseRatioBps / 100).toFixed(2)}%` },
  ];

  return (
    <div className="p-6 space-y-6 max-w-4xl mx-auto">
      <h1 className="text-2xl font-bold">Community Giveback Pool</h1>
      <p className="text-sm text-muted-foreground">
        Real-books computation. The giveback pool is what is left after claims,
        reserves, and the configured expense allowance.
      </p>
      <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
        {cards.map((c) => (
          <div key={c.label} className="border rounded p-4">
            <p className="text-sm text-muted-foreground">{c.label}</p>
            <p className="text-2xl font-bold">{c.value}</p>
          </div>
        ))}
      </div>
      <div className={`border rounded p-4 ${data.isLossMaking ? "border-red-400" : "border-green-500"}`}>
        <p className="text-sm text-muted-foreground">Giveback pool</p>
        <p className="text-3xl font-bold">{nairaFromKobo(data.poolKobo)}</p>
        {data.isLossMaking && (
          <p className="text-sm text-red-600 mt-1">
            Books are loss-making this period — no giveback distribution is due.
          </p>
        )}
      </div>
    </div>
  );
}
