/**
 * ReceiveMoneyScreen.tsx — 2026-12-06 (W55 tranche 3): shows the user's own
 * receiving details from the real profile/wallet endpoints. Nothing is
 * hardcoded — absent fields render as "—".
 */
import React, { useCallback, useState } from 'react';
import { View, Text, ActivityIndicator, ScrollView, RefreshControl, StyleSheet } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { apiClient } from '../api/APIClient';

export default function ReceiveMoneyScreen() {
  const [profile, setProfile] = useState<any>(null);
  const [wallet, setWallet] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setError(null);
    try {
      const [p, w] = await Promise.all([apiClient.getProfile(), apiClient.getWalletBalance()]);
      setProfile(p?.data ?? p);
      setWallet(w?.data ?? w);
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load receiving details.');
    } finally {
      setLoading(false);
    }
  };

  useFocusEffect(useCallback(() => { setLoading(true); load(); }, []));

  const row = (label: string, value: any) => (
    <View style={styles.row} key={label}>
      <Text style={styles.label}>{label}</Text>
      <Text style={styles.value} selectable>{value != null && value !== '' ? String(value) : '—'}</Text>
    </View>
  );

  return (
    <ScrollView style={styles.container} contentContainerStyle={{ padding: 16 }}
      refreshControl={<RefreshControl refreshing={loading} onRefresh={load} tintColor="#3b82f6" />}>
      <Text style={styles.hint}>Share these details with your sender:</Text>
      {error && <Text style={styles.error}>{error}</Text>}
      {loading && !profile ? <ActivityIndicator color="#3b82f6" /> : (
        <View style={styles.card}>
          {row('Name', [profile?.firstName, profile?.lastName].filter(Boolean).join(' ') || null)}
          {row('Phone', profile?.phone)}
          {row('Account / wallet ID', wallet?.accountId ?? wallet?.walletId ?? profile?.walletId)}
          {row('Bank', wallet?.bankName)}
          {row('Account number', wallet?.accountNumber)}
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  hint: { color: '#94a3b8', marginBottom: 12 },
  error: { color: '#f87171', marginBottom: 12 },
  card: { backgroundColor: '#1e293b', borderRadius: 12, padding: 8 },
  row: { flexDirection: 'row', justifyContent: 'space-between', padding: 12, borderBottomWidth: 1, borderBottomColor: '#0f172a' },
  label: { color: '#94a3b8' },
  value: { color: '#f8fafc', fontWeight: '600', maxWidth: '60%', textAlign: 'right' },
});
