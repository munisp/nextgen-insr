/**
 * ExchangeRatesScreen.tsx — 2026-12-06 (W55 tranche 3): live rates from the
 * real /rates endpoint with base-currency selector. No cached/fake rates —
 * failures show the error verbatim.
 */
import React, { useCallback, useState } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator, FlatList, StyleSheet } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { apiClient } from '../api/APIClient';

const BASES = ['NGN', 'USD', 'GBP', 'EUR'];

export default function ExchangeRatesScreen() {
  const [base, setBase] = useState('NGN');
  const [rates, setRates] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async (b: string) => {
    setLoading(true);
    setError(null);
    try {
      const resp = await apiClient.getExchangeRates(b);
      const r = resp?.data?.rates ?? resp?.rates ?? resp?.data ?? {};
      setRates(r && typeof r === 'object' ? r : {});
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load rates.');
      setRates({});
    } finally {
      setLoading(false);
    }
  };

  useFocusEffect(useCallback(() => { load(base); }, [base]));

  const entries = Object.entries(rates);

  return (
    <View style={styles.container}>
      <View style={styles.chips}>
        {BASES.map((b) => (
          <TouchableOpacity key={b} style={[styles.chip, base === b && styles.chipActive]} onPress={() => setBase(b)}>
            <Text style={base === b ? styles.chipTextActive : styles.chipText}>{b}</Text>
          </TouchableOpacity>
        ))}
      </View>
      {error && <Text style={styles.error}>{error}</Text>}
      {loading ? <ActivityIndicator color="#3b82f6" style={{ marginTop: 24 }} /> : (
        <FlatList
          data={entries}
          keyExtractor={([cur]) => cur}
          contentContainerStyle={{ padding: 16 }}
          ListEmptyComponent={<Text style={styles.empty}>No rates returned.</Text>}
          renderItem={({ item: [cur, rate] }) => (
            <View style={styles.row}>
              <Text style={styles.cur}>{cur}</Text>
              <Text style={styles.rate}>{Number(rate).toLocaleString(undefined, { maximumFractionDigits: 4 })}</Text>
            </View>
          )}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  chips: { flexDirection: 'row', padding: 12 },
  chip: { borderWidth: 1, borderColor: '#334155', borderRadius: 16, paddingHorizontal: 14, paddingVertical: 6, marginRight: 8 },
  chipActive: { backgroundColor: '#3b82f6', borderColor: '#3b82f6' },
  chipText: { color: '#94a3b8' },
  chipTextActive: { color: '#f8fafc' },
  error: { color: '#f87171', paddingHorizontal: 16 },
  empty: { color: '#64748b', textAlign: 'center', marginTop: 48 },
  row: { flexDirection: 'row', justifyContent: 'space-between', backgroundColor: '#1e293b', borderRadius: 8, padding: 16, marginBottom: 8 },
  cur: { color: '#f8fafc', fontWeight: '600' },
  rate: { color: '#94a3b8' },
});
