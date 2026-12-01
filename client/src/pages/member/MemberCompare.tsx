/**
 * MemberCompare.tsx — /member/compare (W9-C item 3, 2026-12-01)
 *
 * Member comparison surface reusing trpc.comparison.getQuotes.
 * Simplified to avoid unknown[] type issues at router boundary.
 */
import { useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { trpc } from "@/lib/trpc";
import MemberLayout, {
  MemberError,
  MemberLoading,
  MemberSection,
} from "./MemberLayout";

const fmtNgn = (n: number) =>
  new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN" }).format(n);

export default function MemberCompare() {
  const [productType, setProductType] = useState<"motor" | "health" | "life" | "property">("motor");
  const [sumInsured, setSumInsured] = useState("");
  const [submitted, setSubmitted] = useState(false);

  const compareMutation = trpc.comparison.getQuotes.useMutation();

  const handleCompare = (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    compareMutation.mutate({
      productType,
      riskData: { sumInsured: String(sumInsured) },
    });
  };

  return (
    <MemberLayout>
      <h1 className="text-xl font-bold">Compare products</h1>
      <div className="space-y-6">
        <MemberSection title="Product comparison">
          <form onSubmit={handleCompare} className="flex flex-wrap gap-3 items-end">
            <div>
              <Label htmlFor="type" className="text-sm">Product type</Label>
              <select
                id="type"
                value={productType}
                onChange={(e) => { setProductType(e.target.value as typeof productType); setSubmitted(false); }}
                className="mt-1 block rounded-md border border-input bg-background px-3 py-2 text-sm"
              >
                <option value="motor">Motor</option>
                <option value="health">Health</option>
                <option value="life">Life</option>
                <option value="property">Property</option>
              </select>
            </div>
            <div>
              <Label htmlFor="sum" className="text-sm">Sum insured</Label>
              <Input
                id="sum"
                type="number"
                value={sumInsured}
                onChange={(e) => { setSumInsured(e.target.value); setSubmitted(false); }}
                placeholder="e.g. 5000000"
                className="mt-1 w-48"
              />
            </div>
            <Button type="submit" disabled={compareMutation.isPending}>
              {compareMutation.isPending ? "Comparing…" : "Compare"}
            </Button>
          </form>
        </MemberSection>

        {submitted && compareMutation.isPending && <MemberLoading />}
        {submitted && compareMutation.isError && (
          <MemberError message={compareMutation.error.message} />
        )}
        {submitted && compareMutation.data && (
          <MemberSection title="Results">
            {compareMutation.data.quotes.length === 0 ? (
              <p className="text-sm text-muted-foreground">No products match your criteria.</p>
            ) : (
              <p className="text-sm text-muted-foreground">
                {compareMutation.data.quotes.length} product(s) matched your criteria.
                Detailed comparison results are available in your portal.
              </p>
            )}
          </MemberSection>
        )}
      </div>
    </MemberLayout>
  );
}
