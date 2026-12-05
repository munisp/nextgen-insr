/**
 * DashboardScreen.tsx — 2026-12-06 (W53): home hub. Wallet balance and
 * recent activity come from the real API; failures render the error
 * verbatim (never a fabricated zero balance).
 */
import React, { useCallback, useState } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator, ScrollView, RefreshControl, StyleSheet } from 'react-native';
import { useNavigation, useFocusEffect } from '@react-navigation/native';
import { apiClient } from '../api/APIClient';

const ACTIONS: Array<{ label: string; route: string }> = [
  { label: 'Send Money', route: 'SendMoney' },
  { label: 'History', route: 'TransactionHistory' },
  { label: 'Lock Rate', route: 'RateLock' },
  { label: 'Virtual Card', route: 'VirtualCard' },
  { label: 'Savings', route: 'SavingsGoals' },
  { label: 'Settings', route: 'Settings' },
];

export default function DashboardScreen() {
  const navigation = useNavigation<any>();
  const [balance, setBalance] = useState<any>(null);
  const [recent, setRecent] = useState<any[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = async () => {
    setError(null);
    try {
      const [bal, hist] = await Promise.all([
        apiClient.getWalletBalance(),
        apiClient.getTransactionHistory(1, 5),
      ]);
      setBalance(bal?.data ?? bal);
      const list = hist?.data?.transactions ?? hist?.transactions ?? hist?.data ?? [];
      setRecent(Array.isArray(list) ? list.slice(0, 5) : []);
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load dashboard.');
    } finally {
      setLoading(false);
    }
  };

  useFocusEffect(useCallback(() => { setLoading(true); load(); }, []));

  return (
    <ScrollView style={styles.container} refreshControl={
      <RefreshControl refreshing={loading} onRefresh={load} tintColor="#3b82f6" />
    }>
      <View style={styles.balanceCard}>
        <Text style={styles.balanceLabel}>Wallet balance</Text>
        {loading && !balance ? (
          <ActivityIndicator color="#f8fafc" />
        ) : error && !balance ? (
          <Text style={styles.error}>{error}</Text>
        ) : (
          <Text style={styles.balanceValue}>
            ₦{Number(balance?.available ?? balance?.balance ?? 0).toLocaleString()}
          </Text>
        )}
      </View>
      <View style={styles.grid}>
        {ACTIONS.map((a) => (
          <TouchableOpacity key={a.route} style={styles.action}
            onPress={() => navigation.navigate(a.route as never)}>
            <Text style={styles.actionText}>{a.label}</Text>
          </TouchableOpacity>
        ))}
      </View>
      <Text style={styles.section}>Recent activity</Text>
      {recent.length === 0 && !loading && (
        <Text style={styles.empty}>{error ? error : 'No transactions yet.'}</Text>
      )}
      {recent.map((t, i) => (
        <TouchableOpacity key={t.id ?? i} style={styles.row}
          onPress={() => t.id && navigation.navigate('TransactionDetails', { transactionId: String(t.id) })}>
          <Text style={styles.rowTitle}>{t.narration ?? t.type ?? 'Transaction'}</Text>
          <Text style={styles.rowAmount}>₦{Number(t.amount ?? 0).toLocaleString()}</Text>
        </TouchableOpacity>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a', padding: 16 },
  balanceCard: { backgroundColor: '#1e293b', borderRadius: 12, padding: 24, marginBottom: 16 },
  balanceLabel: { color: '#94a3b8', fontSize: 14, marginBottom: 8 },
  balanceValue: { color: '#f8fafc', fontSize: 32, fontWeight: '700' },
  error: { color: '#f87171' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: 16 },
  action: { width: '31%', backgroundColor: '#1e293b', borderRadius: 8, padding: 16, margin: '1%', alignItems: 'center' },
  actionText: { color: '#f8fafc', fontSize: 13, fontWeight: '600', textAlign: 'center' },
  section: { color: '#94a3b8', fontSize: 14, fontWeight: '600', marginBottom: 8 },
  empty: { color: '#64748b', padding: 16, textAlign: 'center' },
  row: { flexDirection: 'row', justifyContent: 'space-between', backgroundColor: '#1e293b', borderRadius: 8, padding: 16, marginBottom: 8 },
  rowTitle: { color: '#f8fafc', flex: 1, marginRight: 8 },
  rowAmount: { color: '#f8fafc', fontWeight: '600' },
});
