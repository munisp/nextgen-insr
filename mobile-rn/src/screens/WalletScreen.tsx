/**
 * WalletScreen.tsx — 2026-12-06 (W53): wallet balance + virtual cards from
 * the real API. Card create/freeze actions call the real endpoints; failures
 * surface verbatim.
 */
import React, { useCallback, useState } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator, ScrollView, RefreshControl, StyleSheet } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { apiClient } from '../api/APIClient';

export default function WalletScreen() {
  const [balance, setBalance] = useState<any>(null);
  const [cards, setCards] = useState<any[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [acting, setActing] = useState(false);

  const load = async () => {
    setError(null);
    try {
      const [bal, vc] = await Promise.all([apiClient.getWalletBalance(), apiClient.getVirtualCards()]);
      setBalance(bal?.data ?? bal);
      const list = vc?.data?.cards ?? vc?.cards ?? vc?.data ?? [];
      setCards(Array.isArray(list) ? list : []);
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load wallet.');
    } finally {
      setLoading(false);
    }
  };

  useFocusEffect(useCallback(() => { setLoading(true); load(); }, []));

  const createCard = async () => {
    if (acting) return;
    setActing(true);
    setError(null);
    try {
      await apiClient.createVirtualCard('NGN');
      await load();
    } catch (e: any) {
      setError(e?.message ?? 'Card creation failed.');
    } finally {
      setActing(false);
    }
  };

  return (
    <ScrollView style={styles.container} refreshControl={
      <RefreshControl refreshing={loading} onRefresh={load} tintColor="#3b82f6" />
    }>
      <View style={styles.card}>
        <Text style={styles.label}>Available balance</Text>
        {loading && !balance ? (
          <ActivityIndicator color="#f8fafc" />
        ) : (
          <Text style={styles.value}>₦{Number(balance?.available ?? balance?.balance ?? 0).toLocaleString()}</Text>
        )}
      </View>
      {error && <Text style={styles.error}>{error}</Text>}
      <Text style={styles.section}>Virtual cards</Text>
      {cards.length === 0 && !loading && <Text style={styles.empty}>No virtual cards yet.</Text>}
      {cards.map((c, i) => (
        <View key={c.id ?? i} style={styles.row}>
          <Text style={styles.rowTitle}>{c.currency ?? 'NGN'} ·•• {c.last4 ?? '????'}</Text>
          <Text style={styles.rowStatus}>{c.status ?? 'unknown'}</Text>
        </View>
      ))}
      <TouchableOpacity style={styles.primary} onPress={createCard} disabled={acting}>
        {acting ? <ActivityIndicator color="#f8fafc" /> : <Text style={styles.primaryText}>Create NGN virtual card</Text>}
      </TouchableOpacity>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a', padding: 16 },
  card: { backgroundColor: '#1e293b', borderRadius: 12, padding: 24, marginBottom: 16 },
  label: { color: '#94a3b8', fontSize: 14, marginBottom: 8 },
  value: { color: '#f8fafc', fontSize: 32, fontWeight: '700' },
  error: { color: '#f87171', marginBottom: 12 },
  section: { color: '#94a3b8', fontSize: 14, fontWeight: '600', marginBottom: 8 },
  empty: { color: '#64748b', padding: 16, textAlign: 'center' },
  row: { flexDirection: 'row', justifyContent: 'space-between', backgroundColor: '#1e293b', borderRadius: 8, padding: 16, marginBottom: 8 },
  rowTitle: { color: '#f8fafc' },
  rowStatus: { color: '#94a3b8' },
  primary: { backgroundColor: '#3b82f6', borderRadius: 8, padding: 16, alignItems: 'center', marginTop: 8 },
  primaryText: { color: '#f8fafc', fontSize: 16, fontWeight: '600' },
});
