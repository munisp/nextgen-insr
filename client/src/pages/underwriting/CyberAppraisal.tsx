/**
 * CyberAppraisal.tsx — W10-A (2026-12-01) cyber risk assessment surface.
 *
 * Underwriter-facing view of a cyber_risk_assessment: section scores,
 * overall tier, coverage cap, referral linkage, and decline recommendation.
 * Route: /underwriting/cyber-appraisal?assessmentId=<id>
 * (registration for lead — not wired into App.tsx per partition).
 */
import { useState } from "react";
import { useSearch } from "wouter";
import { trpc } from "@/lib/trpc";
import DashboardLayout from "@/components/DashboardLayout";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

const tierColors: Record<string, string> = {
  low: "bg-emerald-500",
  medium: "bg-amber-500",
  high: "bg-orange-500",
  critical: "bg-rose-500",
};

export default function CyberAppraisal() {
  const search = useSearch();
  const assessmentId = Number(new URLSearchParams(search).get("assessmentId"));
  const [outcome, setOutcome] = useState<string | null>(null);

  const assessment = trpc.cyberRisk.getAssessment.useQuery(
    { assessmentId },
    { retry: false, enabled: Number.isInteger(assessmentId) && assessmentId > 0 }
  );

  if (!Number.isInteger(assessmentId) || assessmentId <= 0) {
    return (
      <DashboardLayout>
        <div className="p-6">
          <p className="text-sm text-muted-foreground">
            No assessment selected — pick one from the{" "}
            <a href="/underwriting-queue" className="underline">
              underwriting queue
            </a>
            .
          </p>
        </div>
      </DashboardLayout>
    );
  }

  const a = assessment.data;
  const sections = (a?.sectionScores ?? {}) as Record<string, number>;

  return (
    <DashboardLayout>
      <div className="p-6 space-y-6">
        <div>
          <h1 className="text-2xl font-bold">Cyber Risk Appraisal</h1>
          <p className="text-muted-foreground">
            Organization security posture and underwriting implications
          </p>
        </div>

        {outcome && <p role="status" className="text-sm font-medium">{outcome}</p>}

        {assessment.isLoading ? (
          <div className="space-y-2" aria-busy="true">
            {[0, 1, 2].map(i => (
              <div key={i} className="h-16 rounded bg-muted animate-pulse" />
            ))}
          </div>
        ) : assessment.error ? (
          <p role="alert" className="text-sm text-destructive">
            {assessment.error.message}
          </p>
        ) : a ? (
          <>
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  {a.organizationName}
                  <Badge className={tierColors[a.riskTier ?? "low"] ?? "bg-gray-500"}>
                    {a.riskTier ?? "unscored"}
                  </Badge>
                  <Badge variant="outline">v{a.questionnaireVersion}</Badge>
                </CardTitle>
              </CardHeader>
              <CardContent className="text-sm space-y-2">
                <p>Ref: {a.applicationRef}</p>
                <p>Overall score: {a.overallScore ?? "—"}</p>
                {a.referralApplicationId && (
                  <p className="text-rose-700">
                    UW referral: #{a.referralApplicationId}
                  </p>
                )}
              </CardContent>
            </Card>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {Object.entries(sections).map(([section, score]) => (
                <Card key={section}>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-sm capitalize">{section.replace("_", " ")}</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <div className="w-full bg-muted rounded h-4 overflow-hidden">
                      <div
                        className="h-full bg-primary transition-all"
                        style={{ width: `${Math.min(100, Math.max(0, score))}%` }}
                      />
                    </div>
                    <p className="text-xs text-muted-foreground mt-1">{score.toFixed(2)} / 100</p>
                  </CardContent>
                </Card>
              ))}
            </div>

            {/* Coverage cap and decline recommendation */}
            {a.riskTier && (
              <Card>
                <CardHeader>
                  <CardTitle>Underwriting Decision Aids</CardTitle>
                </CardHeader>
                <CardContent className="text-sm space-y-2">
                  <p>
                    Coverage cap:{" "}
                    {a.riskTier === "high"
                      ? "₦500,000,000"
                      : a.riskTier === "critical"
                        ? "₦100,000,000"
                        : "Uncapped"}
                  </p>
                  {a.riskTier === "critical" && (
                    <p className="text-rose-700 font-medium">
                      Decline recommended: unremediated critical findings present
                    </p>
                  )}
                  {(a.riskTier === "high" || a.riskTier === "critical") && (
                    <p className="text-amber-700">
                      Mandatory UW referral required before bind
                    </p>
                  )}
                </CardContent>
              </Card>
            )}
          </>
        ) : null}
      </div>
    </DashboardLayout>
  );
}
