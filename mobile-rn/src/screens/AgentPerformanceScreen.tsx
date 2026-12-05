/**
 * AgentPerformanceScreen.tsx — 2026-12-06 (W55 tranche 3): agent leaderboard
 * from the real /analytics/agent-leaderboard endpoint with period selector.
 */
import React, { useCallback, useState } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator, FlatList, StyleSheet } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { apiClient } from '../api/APIClient';

const PERIODS = [{ label: '7d', days: 7 }, { label: '30d', days: 30 }, { label: '90d', days: 90 }];

export default function AgentPerformanceScreen() {
  const [days, setDays] = useState(30);
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async (d: number) => {
    setLoading(true);
    setError(null);
    try {
      const resp = await apiClient.getAgentLeaderboard(d);
      const list = resp?.data?.leaderboard ?? resp?.leaderboard ?? resp?.data ?? [];
      setItems(Array.isArray(list) ? list : []);
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load leaderboard.');
      setItems([]);
    } finally {
      setLoading(false);
    }
  };

  useFocusEffect(useCallback(() => { load(days); }, [days]));

  return (
    <View style={styles.container}>
      <View style={styles.chips}>
        {PERIODS.map((p) => (
          <TouchableOpacity key={p.days} style={[styles.chip, days === p.days && styles.chipActive]} onPress={() => setDays(p.days)}>
            <Text style={days === p.days ? styles.chipTextActive : styles.chipText}>{p.label}</Text>
          </TouchableOpacity>
        ))}
      </View>
      {error && <Text style={styles.error}>{error}</Text>}
      {loading ? <ActivityIndicator color="#3b82f6" style={{ marginTop: 24 }} /> : (
        <FlatList
          data={items}
          keyExtractor={(a, i) => String(a.agentId ?? a.id ?? i)}
          contentContainerStyle={{ padding: 16 }}
          ListEmptyComponent={<Text style={styles.empty}>No performance data for this period.</Text>}
          renderItem={({ item, index }) => (
            <View style={styles.row}>
              <Text style={styles.rank}>#{item.rank ?? index + 1}</Text>
              <View style={{ flex: 1 }}>
                <Text style={styles.rowTitle}>{item.name ?? item.agentName ?? item.agentId ?? 'Agent'}</Text>
                <Text style={styles.rowMeta}>
                  {item.transactions != null ? `${item.transactions} txns` : ''}
                  {item.volume != null ? ` · ₦${Number(item.volume).toLocaleString()}` : ''}
                </Text>
              </View>
              {item.points != null && <Text style={styles.points}>{item.points} pts</Text>}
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
  row: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#1e293b', borderRadius: 8, padding: 16, marginBottom: 8 },
  rank: { color: '#3b82f6', fontWeight: '700', marginRight: 12 },
  rowTitle: { color: '#f8fafc', fontWeight: '600', marginBottom: 2 },
  rowMeta: { color: '#94a3b8', fontSize: 12 },
  points: { color: '#f8fafc', fontWeight: '600' },
});
