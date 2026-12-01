/**
 * TelematicsScreen.tsx — W9-C item 1 (2026-12-01): REAL member wiring.
 *
 * Replaces the dated honest-unavailable stub with actual memberTelematics
 * queries via the app's memberTrpc service. Pattern follows
 * SavingsScreen/ParametricScreen (memberQuery usage).
 *
 * Honest unavailable state remains: when the sidecar is down, the queries
 * error and an error card is shown (not fabricated scores).
 */
import React from "react";
import { View, Text, StyleSheet, ScrollView, ActivityIndicator } from "react-native";
import { Card, Button } from "react-native-paper";
import { memberTrpc } from "../services/memberTrpc";

const fmtDate = (d: string | Date | null | undefined) =>
  d ? new Date(d).toLocaleDateString("en-NG") : "—";

export default function TelematicsScreen() {
  const scoreQuery = memberTrpc.memberTelematics.myDrivingScore.useQuery({ periodDays: 30 });
  const tripsQuery = memberTrpc.memberTelematics.myTrips.useQuery({ limit: 10, offset: 0 });
  const adjQuery = memberTrpc.memberTelematics.myPremiumAdjustment.useQuery();

  const isLoading = scoreQuery.isLoading || tripsQuery.isLoading || adjQuery.isLoading;
  const isError = scoreQuery.isError || tripsQuery.isError || adjQuery.isError;

  if (isLoading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" />
        <Text style={styles.body}>Loading telematics…</Text>
      </View>
    );
  }

  if (isError) {
    return (
      <View style={styles.center}>
        <Text style={styles.title}>Telematics unavailable</Text>
        <Text style={styles.body}>
          The telematics service is temporarily unreachable. Your premium is
          never adjusted by unverified data.
        </Text>
        <Button
          mode="outlined"
          onPress={() => {
            scoreQuery.refetch();
            tripsQuery.refetch();
            adjQuery.refetch();
          }}
          style={{ marginTop: 12 }}
        >
          Retry
        </Button>
      </View>
    );
  }

  const score = scoreQuery.data;
  const trips = tripsQuery.data;
  const adj = adjQuery.data;

  const noPolicy = score?.recommendation === "no_telematics_policy";

  return (
    <ScrollView style={styles.container}>
      {noPolicy ? (
        <Card style={styles.card}>
          <Card.Content>
            <Text style={styles.title}>No telematics policy</Text>
            <Text style={styles.body}>
              Usage-based insurance is available for motor policies with a
              paired device. Contact your agent to enable telematics.
            </Text>
          </Card.Content>
        </Card>
      ) : (
        <>
          <Card style={styles.card}>
            <Card.Content>
              <Text style={styles.title}>Driving score</Text>
              <Text style={[styles.score, score && score.score != null && score.score >= 80 ? styles.good : score && score.score != null && score.score >= 60 ? styles.medium : styles.bad]}>
                {score?.score ?? "—"}
              </Text>
              <Text style={styles.body}>
                Events: {score?.events ?? 0} · Hard brakes: {score?.hardBrakes ?? 0} · Speeding: {score?.speedingEvents ?? 0}
              </Text>
            </Card.Content>
          </Card>

          <Card style={styles.card}>
            <Card.Content>
              <Text style={styles.title}>Premium adjustment</Text>
              <Text style={styles.body}>
                {adj && adj.adjustmentPct !== 0
                  ? `${Math.abs(adj.adjustmentPct)}% ${adj.adjustmentPct < 0 ? "discount" : "loading"}`
                  : "Standard rate"}
              </Text>
              {adj?.effectiveFrom ? (
                <Text style={styles.caption}>Effective: {fmtDate(adj.effectiveFrom)}</Text>
              ) : null}
            </Card.Content>
          </Card>

          <Card style={styles.card}>
            <Card.Content>
              <Text style={styles.title}>Recent trips</Text>
              {trips && trips.trips.length > 0 ? (
                trips.trips.map((t) => (
                  <View key={t.id} style={styles.tripRow}>
                    <Text style={styles.body}>{fmtDate(t.startTime)}</Text>
                    <Text style={styles.body}>{t.distanceKm} km · {t.durationMinutes} min · score {t.score}</Text>
                  </View>
                ))
              ) : (
                <Text style={styles.body}>No trips recorded.</Text>
              )}
            </Card.Content>
          </Card>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#f8fafc", padding: 16 },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 32, backgroundColor: "#f8fafc" },
  card: { marginBottom: 12 },
  title: { fontSize: 16, fontWeight: "700", color: "#1f2937", marginBottom: 8 },
  body: { fontSize: 14, color: "#4b5563", lineHeight: 20 },
  caption: { fontSize: 12, color: "#9ca3af", marginTop: 4 },
  score: { fontSize: 48, fontWeight: "800", marginVertical: 8 },
  good: { color: "#16a34a" },
  medium: { color: "#d97706" },
  bad: { color: "#dc2626" },
  tripRow: { marginBottom: 8, paddingBottom: 8, borderBottomWidth: 1, borderBottomColor: "#e5e7eb" },
});
