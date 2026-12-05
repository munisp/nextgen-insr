/**
 * CardsScreen.tsx — 2026-12-06 (W55 tranche 3): virtual cards from the real
 * /wallet/virtual-cards endpoint with freeze action. Failures verbatim.
 */
import React, { useCallback, useState } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator, FlatList, StyleSheet } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { apiClient } from '../api/APIClient';

export default function CardsScreen() {
  const [cards, setCards] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [actingId, setActingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setError(null);
    try {
      const resp = await apiClient.getVirtualCards();
      const list = resp?.data?.cards ?? resp?.cards ?? resp?.data ?? [];
      setCards(Array.isArray(list) ? list : []);
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load cards.');
    } finally {
      setLoading(false);
    }
  };

  useFocusEffect(useCallback(() => { setLoading(true); load(); }, []));

  const freeze = async (id: string) => {
    setActingId(id);
    setError(null);
    try {
      await apiClient.freezeVirtualCard(id);
      await load();
    } catch (e: any) {
      setError(e?.message ?? 'Freeze failed.');
    } finally {
      setActingId(null);
    }
  };

  return (
    <View style={styles.container}>
      {error && <Text style={styles.error}>{error}</Text>}
      {loading ? <ActivityIndicator color="#3b82f6" style={{ marginTop: 24 }} /> : (
        <FlatList
          data={cards}
          keyExtractor={(c, i) => String(c.id ?? i)}
          contentContainerStyle={{ padding: 16 }}
          ListEmptyComponent={<Text style={styles.empty}>No cards yet. Create one from the Wallet screen.</Text>}
          renderItem={({ item }) => (
            <View style={styles.card}>
              <Text style={styles.pan}>{item.currency ?? 'NGN'} ·•• {item.last4 ?? '????'}</Text>
              <Text style={styles.meta}>status: {item.status ?? 'unknown'}</Text>
              {item.status !== 'frozen' && item.id != null && (
                <TouchableOpacity style={styles.freezeBtn} onPress={() => freeze(String(item.id))}
                  disabled={actingId === String(item.id)}>
                  {actingId === String(item.id)
                    ? <ActivityIndicator color="#f8fafc" size="small" />
                    : <Text style={styles.freezeText}>Freeze card</Text>}
                </TouchableOpacity>
              )}
            </View>
          )}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  error: { color: '#f87171', padding: 16 },
  empty: { color: '#64748b', textAlign: 'center', marginTop: 48 },
  card: { backgroundColor: '#1e293b', borderRadius: 12, padding: 20, marginBottom: 12 },
  pan: { color: '#f8fafc', fontSize: 18, fontWeight: '700', marginBottom: 6 },
  meta: { color: '#94a3b8', marginBottom: 12 },
  freezeBtn: { backgroundColor: '#b91c1c', borderRadius: 8, padding: 12, alignItems: 'center' },
  freezeText: { color: '#f8fafc', fontWeight: '600' },
});
