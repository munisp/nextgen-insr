/**
 * CustomerWalletScreen.tsx — 2026-12-06 (W55 tranche 3): customer wallet
 * balance + transactions + top-up, all real endpoints. Errors verbatim.
 */
import React, { useCallback, useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, ActivityIndicator, ScrollView, RefreshControl, StyleSheet } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { apiClient } from '../api/APIClient';

export default function CustomerWalletScreen() {
  const [wallet, setWallet] = useState<any>(null);
  const [txns, setTxns] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [amount, setAmount] = useState('');
  const [toppingUp, setToppingUp] = useState(false);

  const load = async () => {
    setError(null);
    try {
      const [w, t] = await Promise.all([apiClient.getCustomerWallet(), apiClient.getCustomerTransactions(1, 10)]);
      setWallet(w?.data ?? w);
      const list = t?.data?.transactions ?? t?.transactions ?? t?.data ?? [];
      setTxns(Array.isArray(list) ? list : []);
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load wallet.');
    } finally {
      setLoading(false);
    }
  };

  useFocusEffect(useCallback(() => { setLoading(true); load(); }, []));

  const topUp = async () => {
    const amt = Number(amount);
    if (!amt || amt <= 0 || toppingUp) return;
    setToppingUp(true);
    setError(null);
    try {
      await apiClient.topUpCustomerWallet(amt);
      setAmount('');
      await load();
    } catch (e: any) {
      setError(e?.message ?? 'Top-up failed.');
    } finally {
      setToppingUp(false);
    }
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={{ padding: 16 }}
      refreshControl={<RefreshControl refreshing={loading} onRefresh={load} tintColor="#3b82f6" />}>
      <View style={styles.card}>
        <Text style={styles.label}>Balance</Text>
        {loading && !wallet ? <ActivityIndicator color="#f8fafc" /> : (
          <Text style={styles.value}>₦{Number(wallet?.balance ?? wallet?.available ?? 0).toLocaleString()}</Text>
        )}
        {wallet?.status && <Text style={styles.meta}>status: {wallet.status}</Text>}
      </View>
      {error && <Text style={styles.error}>{error}</Text>}
      <View style={styles.topUpRow}>
        <TextInput style={[styles.input, { flex: 1, marginBottom: 0, marginRight: 8 }]} placeholder="Top-up amount"
          placeholderTextColor="#64748b" keyboardType="decimal-pad" value={amount} onChangeText={setAmount} />
        <TouchableOpacity style={styles.primarySmall} onPress={topUp} disabled={toppingUp}>
          {toppingUp ? <ActivityIndicator color="#f8fafc" size="small" /> : <Text style={styles.primaryText}>Top up</Text>}
        </TouchableOpacity>
      </View>
      <Text style={styles.section}>Recent wallet activity</Text>
      {txns.length === 0 && !loading && <Text style={styles.empty}>No wallet transactions yet.</Text>}
      {txns.map((t, i) => (
        <View key={t.id ?? i} style={styles.row}>
          <Text style={styles.rowTitle}>{t.narration ?? t.type ?? 'Transaction'}</Text>
          <Text style={styles.rowAmount}>₦{Number(t.amount ?? 0).toLocaleString()}</Text>
        </View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  card: { backgroundColor: '#1e293b', borderRadius: 12, padding: 24, marginBottom: 16 },
  label: { color: '#94a3b8', fontSize: 14, marginBottom: 8 },
  value: { color: '#f8fafc', fontSize: 32, fontWeight: '700' },
  meta: { color: '#94a3b8', marginTop: 6 },
  error: { color: '#f87171', marginBottom: 12 },
  topUpRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 16 },
  input: { backgroundColor: '#1e293b', color: '#f8fafc', borderRadius: 8, padding: 14 },
  primarySmall: { backgroundColor: '#3b82f6', borderRadius: 8, padding: 14 },
  primaryText: { color: '#f8fafc', fontWeight: '600' },
  section: { color: '#94a3b8', fontSize: 14, fontWeight: '600', marginBottom: 8 },
  empty: { color: '#64748b', textAlign: 'center', marginTop: 24 },
  row: { flexDirection: 'row', justifyContent: 'space-between', backgroundColor: '#1e293b', borderRadius: 8, padding: 16, marginBottom: 8 },
  rowTitle: { color: '#f8fafc', flex: 1, marginRight: 8 },
  rowAmount: { color: '#f8fafc', fontWeight: '600' },
});
