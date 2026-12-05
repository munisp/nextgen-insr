/**
 * MultiCurrencyScreen.tsx — 2026-12-06 (W55 tranche 3): multi-base rate view
 * from the real /rates endpoint. Renders whatever currencies the server
 * returns; no fabricated rates.
 */
import React, { useCallback, useState } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator, SectionList, StyleSheet } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { apiClient } from '../api/APIClient';

const BASES = ['NGN', 'USD', 'GBP', 'EUR'];

export default function MultiCurrencyScreen() {
  const [sections, setSections] = useState<Array<{ title: string; data: Array<[string, number]> }>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const results = await Promise.all(BASES.map((b) => apiClient.getCurrencyRates(b)));
        const secs = BASES.map((b, i) => {
        const resp = results[i];
        const r = resp?.data?.rates ?? resp?.rates ?? resp?.data ?? {};
        return { title: b, data: Object.entries(r && typeof r === 'object' ? r : {}) as Array<[string, number]> };
      });
      setSections(secs);
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load rates.');
      setSections([]);
    } finally {
      setLoading(false);
    }
  };

  useFocusEffect(useCallback(() => { load(); }, []));

  return (
    <View style={styles.container}>
      {error && <Text style={styles.error}>{error}</Text>}
      {loading ? <ActivityIndicator color="#3b82f6" style={{ marginTop: 24 }} /> : (
        <SectionList
          sections={sections}
          keyExtractor={([cur], i) => `${cur}-${i}`}
          contentContainerStyle={{ padding: 16 }}
          renderSectionHeader={({ section }) => <Text style={styles.sectionHeader}>Base: {section.title}</Text>}
          renderItem={({ item: [cur, rate] }) => (
            <View style={styles.row}>
              <Text style={styles.cur}>{cur}</Text>
              <Text style={styles.rate}>{Number(rate).toLocaleString(undefined, { maximumFractionDigits: 4 })}</Text>
            </View>
          )}
          ListEmptyComponent={<Text style={styles.empty}>No rates returned.</Text>}
        />
      )}
      <TouchableOpacity style={styles.refresh} onPress={load}>
        <Text style={styles.refreshText}>Refresh</Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  error: { color: '#f87171', padding: 16 },
  empty: { color: '#64748b', textAlign: 'center', marginTop: 48 },
  sectionHeader: { color: '#3b82f6', fontWeight: '700', marginTop: 16, marginBottom: 8 },
  row: { flexDirection: 'row', justifyContent: 'space-between', backgroundColor: '#1e293b', borderRadius: 8, padding: 14, marginBottom: 6 },
  cur: { color: '#f8fafc', fontWeight: '600' },
  rate: { color: '#94a3b8' },
  refresh: { padding: 16, alignItems: 'center' },
  refreshText: { color: '#3b82f6' },
});
