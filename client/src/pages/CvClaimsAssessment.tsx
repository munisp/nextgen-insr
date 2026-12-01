/**
 * CvClaimsAssessment.tsx — /cv-claims-assessment (2026-12-01, W9-B item 4).
 * Rebuilt on DashboardLayout + shadcn cards + Tabs + skeleton/error/empty
 * states (pattern: DynamicPricingPage.tsx). Real trpc.cvClaims.getAssessments
 * wiring preserved; zero behavior regression on the data path.
 */
import { useState } from "react";
import { trpc } from "@/lib/trpc";
import DashboardLayout from "@/components/DashboardLayout";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

export default function CvClaimsAssessment() {
  const [claimId, setClaimId] = useState("");
  const [activeTab, setActiveTab] = useState("assessments");
  const id = Number(claimId);
  const enabled = Number.isInteger(id) && id > 0;

  const assessments = trpc.cvClaims.getAssessments.useQuery(
    { claimId: id },
    { enabled, retry: false }
  );

  return (
    <DashboardLayout>
      <div className="p-6 space-y-6">
        <div>
          <h1 className="text-2xl font-bold">CV Claims Assessment</h1>
          <p className="text-muted-foreground">
            AI damage assessments from the CV claims adjuster
          </p>
        </div>

        <div className="max-w-md">
          <Input
            placeholder="Claim ID"
            value={claimId}
            onChange={(e) => setClaimId(e.target.value)}
          />
        </div>

        {assessments.isError && (
          <Card>
            <CardContent className="py-6 text-destructive">
              Failed to load assessments: {assessments.error.message}
            </CardContent>
          </Card>
        )}

        {assessments.isLoading && enabled && (
          <div className="space-y-4" aria-busy="true" aria-label="Loading assessments">
            {[0, 1].map((i) => (
              <Card key={i}>
                <CardContent className="py-6">
                  <div className="h-4 w-32 rounded bg-muted animate-pulse mb-2" />
                  <div className="h-4 w-48 rounded bg-muted animate-pulse" />
                </CardContent>
              </Card>
            ))}
          </div>
        )}

        {assessments.data && assessments.data.length === 0 && enabled && (
          <p className="text-sm text-muted-foreground">
            No CV damage assessments recorded for this claim.
          </p>
        )}

        {assessments.data && assessments.data.length > 0 && (
          <Tabs value={activeTab} onValueChange={setActiveTab}>
            <TabsList>
              <TabsTrigger value="assessments">
                Assessments ({assessments.data.length})
              </TabsTrigger>
              <TabsTrigger value="summary">Summary</TabsTrigger>
            </TabsList>

            <TabsContent value="assessments" className="space-y-4 mt-4">
              {assessments.data.map((a) => (
                <Card key={a.id}>
                  <CardHeader className="pb-2">
                    <CardTitle className="text-base flex items-center gap-2">
                      Assessment #{a.id}
                      {a.autoApproved && (
                        <Badge variant="outline">auto-approved signal</Badge>
                      )}
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-1 text-sm">
                    <p>Type: {a.damageType}</p>
                    <p>
                      Estimated repair cost: ₦
                      {Number(a.estimatedRepairCost ?? 0).toLocaleString()}
                    </p>
                    <p>Confidence: {Number(a.confidenceScore ?? 0).toFixed(2)}</p>
                    <p>Model: {a.modelVersion}</p>
                    <p className="text-muted-foreground">
                      Assessed: {String(a.assessedAt)}
                    </p>
                  </CardContent>
                </Card>
              ))}
            </TabsContent>

            <TabsContent value="summary" className="mt-4">
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">Assessment summary</CardTitle>
                </CardHeader>
                <CardContent className="text-sm space-y-1">
                  <p>Total assessments: {assessments.data.length}</p>
                  <p>
                    Avg confidence:{" "}
                    {(
                      assessments.data.reduce(
                        (sum, a) => sum + Number(a.confidenceScore ?? 0),
                        0
                      ) / assessments.data.length
                    ).toFixed(2)}
                  </p>
                  <p>
                    Total estimated cost: ₦
                    {assessments.data
                      .reduce((sum, a) => sum + Number(a.estimatedRepairCost ?? 0), 0)
                      .toLocaleString()}
                  </p>
                </CardContent>
              </Card>
            </TabsContent>
          </Tabs>
        )}
      </div>
    </DashboardLayout>
  );
}
