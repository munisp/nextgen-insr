/**
 * MemberTelematics.tsx — /member/telematics (W9-C item 1, 2026-12-01)
 *
 * Member-scoped telematics dashboard: driving score gauge, trip list,
 * premium-adjustment card. Wired to memberTelematics.myDrivingScore /
 * myTrips / myPremiumAdjustment.
 *
 * Honest states: loading skeletons, empty (no telematics policy),
 * error/unavailable (sidecar down), real data.
 */
import { useState } from "react";

import { trpc } from "@/lib/trpc";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import MemberLayout, {
  MemberError,
  MemberLoading,
  MemberSection,
} from "./MemberLayout";

const fmtDate = (d: string | Date | null | undefined) =>
  d ? new Date(d).toLocaleDateString("en-NG") : "—";

function ScoreGauge({ score }: { score: number | null }) {
  if (score == null) {
    return (
      <div className="rounded-lg border p-6 text-center">
        <p className="text-sm text-muted-foreground">
          No telematics policy on file
        </p>
        <p className="text-xs text-muted-foreground mt-1">
          Usage-based insurance is available for motor policies with a
          paired device.
        </p>
      </div>
    );
  }
  const color =
    score >= 80 ? "text-green-600" : score >= 60 ? "text-amber-600" : "text-red-600";
  const label =
    score >= 80 ? "Discount eligible" : score >= 60 ? "Standard rate" : "Loading applied";
  return (
    <div className="rounded-lg border p-6 text-center">
      <div className={`text-5xl font-bold ${color}`}>{score}</div>
      <p className="text-sm text-muted-foreground mt-2">Driving score (30 days)</p>
      <Badge variant={score >= 80 ? "default" : score >= 60 ? "secondary" : "destructive"} className="mt-2">
        {label}
      </Badge>
    </div>
  );
}

function PremiumCard({
  adjustment,
}: {
  adjustment: { adjustmentPct: number; basis: string; effectiveFrom: string | null } | undefined;
}) {
  if (!adjustment) return null;
  const pct = adjustment.adjustmentPct;
  const label = pct < 0 ? `${Math.abs(pct)}% discount` : pct > 0 ? `${pct}% loading` : "Standard rate";
  return (
    <div className="rounded-lg border p-4">
      <h3 className="text-sm font-medium">Premium adjustment</h3>
      <p className="text-lg font-semibold mt-1">{label}</p>
      <p className="text-xs text-muted-foreground mt-1">Basis: {adjustment.basis}</p>
      {adjustment.effectiveFrom ? (
        <p className="text-xs text-muted-foreground">Effective: {fmtDate(adjustment.effectiveFrom)}</p>
      ) : null}
    </div>
  );
}

export default function MemberTelematics() {
  const [tripOffset, setTripOffset] = useState(0);

  const scoreQuery = trpc.memberTelematics.myDrivingScore.useQuery({ periodDays: 30 });
  const tripsQuery = trpc.memberTelematics.myTrips.useQuery({ limit: 10, offset: tripOffset });
  const adjQuery = trpc.memberTelematics.myPremiumAdjustment.useQuery();

  const isLoading = scoreQuery.isLoading || tripsQuery.isLoading || adjQuery.isLoading;
  const isError = scoreQuery.isError || tripsQuery.isError || adjQuery.isError;

  if (isLoading) {
    return (
      <MemberLayout>
        <h1 className="text-xl font-bold">Telematics</h1>
        <MemberLoading />
      </MemberLayout>
    );
  }

  if (isError) {
    const errMsg =
      scoreQuery.error?.message ?? tripsQuery.error?.message ?? adjQuery.error?.message ?? "";
    return (
      <MemberLayout>
        <h1 className="text-xl font-bold">Telematics</h1>
        <MemberError message={errMsg} />
      </MemberLayout>
    );
  }

  const score = scoreQuery.data;
  const trips = tripsQuery.data;
  const adj = adjQuery.data;

  return (
    <MemberLayout>
      <h1 className="text-xl font-bold">Telematics</h1>
      <div className="space-y-6">
        <MemberSection title="Driving score">
          <div className="grid gap-4 md:grid-cols-2">
            <ScoreGauge score={score?.score ?? null} />
            <PremiumCard adjustment={adj} />
          </div>
          {score && score.score != null ? (
            <div className="flex flex-wrap gap-4 text-sm text-muted-foreground mt-2">
              <span>Events: {score.events}</span>
              <span>Hard brakes: {score.hardBrakes}</span>
              <span>Speeding: {score.speedingEvents}</span>
            </div>
          ) : null}
        </MemberSection>

        <MemberSection title="Recent trips">
          {trips && trips.trips.length > 0 ? (
            <>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Date</TableHead>
                    <TableHead>Distance</TableHead>
                    <TableHead>Duration</TableHead>
                    <TableHead>Score</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {trips.trips.map((t) => (
                    <TableRow key={t.id}>
                      <TableCell>{fmtDate(t.startTime)}</TableCell>
                      <TableCell>{t.distanceKm} km</TableCell>
                      <TableCell>{t.durationMinutes} min</TableCell>
                      <TableCell>{t.score}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              <div className="flex gap-2 pt-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={tripOffset === 0}
                  onClick={() => setTripOffset((o) => Math.max(0, o - 10))}
                >
                  Previous
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!trips || trips.total <= tripOffset + 10}
                  onClick={() => setTripOffset((o) => o + 10)}
                >
                  Next
                </Button>
              </div>
            </>
          ) : (
            <p className="text-sm text-muted-foreground">No trips recorded.</p>
          )}
        </MemberSection>
      </div>
    </MemberLayout>
  );
}
