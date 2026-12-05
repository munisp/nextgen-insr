/**
 * TransactionsScreen.tsx — 2026-12-06 (W54 tranche 2): paginated transaction
 * list with filter chips, from the real /transactions endpoint. Row taps open
 * TransactionDetail. Errors and empty states are honest.
 */
import React, { useCallback, useState } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator, FlatList, StyleSheet } from 'react-native';
import { useNavigation, useFocusEffect } from '@react-navigation/native';
import { apiClient } from '../api/APIClient';

const FILTERS = ['all', 'send', 'receive', 'cash-in', 'cash-out'];

export default function TransactionsScreen() {
  const navigation = useNavigation<any>();
  const [filter, setFilter] = useState('all');
  const [items, setItems] = useState<any[]>([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchPage = async (pageNum: number, activeFilter: string, append: boolean) => {
    setError(null);
    try {
      const resp = await apiClient.getTransactionHistory(pageNum, 20);
      const list = resp?.data?.transactions ?? resp?.transactions ?? resp?.data ?? [];
      let rows = Array.isArray(list) ? list : [];
      if (activeFilter !== 'all') {
        rows = rows.filter((t: any) => String(t.type ?? '').toLowerCase().includes(activeFilter));
      }
      setItems((prev) => (append ? [...prev, ...rows] : rows));
      setHasMore(rows.length === 20);
      setPage(pageNum);
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load transactions.');
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  };

  useFocusEffect(useCallback(() => { setLoading(true); fetchPage(1, filter, false); }, [filter]));

  const loadMore = () => {
    if (!hasMore || loadingMore || loading) return;
    setLoadingMore(true);
    fetchPage(page + 1, filter, true);
  };

  return (
    <View style={styles.container}>
      <View style={styles.chips}>
        {FILTERS.map((f) => (
          <TouchableOpacity key={f} style={[styles.chip, filter === f && styles.chipActive]} onPress={() => setFilter(f)}>
            <Text style={filter === f ? styles.chipTextActive : styles.chipText}>{f}</Text>
          </TouchableOpacity>
        ))}
      </View>
      {error && <Text style={styles.error}>{error}</Text>}
      {loading ? <ActivityIndicator color="#3b82f6" style={{ marginTop: 24 }} /> : (
        <FlatList
          data={items}
          keyExtractor={(t, i) => String(t.id ?? i)}
          contentContainerStyle={{ padding: 16 }}
          onEndReached={loadMore}
          onEndReachedThreshold={0.4}
          ListEmptyComponent={<Text style={styles.empty}>No transactions found.</Text>}
          ListFooterComponent={loadingMore ? <ActivityIndicator color="#3b82f6" /> : null}
          renderItem={({ item }) => (
            <TouchableOpacity style={styles.row}
              onPress={() => item.id && navigation.navigate('TransactionDetail', { transactionId: String(item.id) })}>
              <View style={{ flex: 1, marginRight: 8 }}>
                <Text style={styles.rowTitle}>{item.narration ?? item.type ?? 'Transaction'}</Text>
                <Text style={styles.rowMeta}>{item.status ?? ''} · {item.createdAt ?? item.created_at ?? ''}</Text>
              </View>
              <Text style={styles.rowAmount}>₦{Number(item.amount ?? 0).toLocaleString()}</Text>
            </TouchableOpacity>
          )}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', padding: 12 },
  chip: { borderWidth: 1, borderColor: '#334155', borderRadius: 16, paddingHorizontal: 12, paddingVertical: 6, marginRight: 8, marginBottom: 4 },
  chipActive: { backgroundColor: '#3b82f6', borderColor: '#3b82f6' },
  chipText: { color: '#94a3b8' },
  chipTextActive: { color: '#f8fafc' },
  error: { color: '#f87171', paddingHorizontal: 16 },
  empty: { color: '#64748b', textAlign: 'center', marginTop: 48 },
  row: { flexDirection: 'row', justifyContent: 'space-between', backgroundColor: '#1e293b', borderRadius: 8, padding: 16, marginBottom: 8 },
  rowTitle: { color: '#f8fafc', fontWeight: '600', marginBottom: 4 },
  rowMeta: { color: '#94a3b8', fontSize: 12 },
  rowAmount: { color: '#f8fafc', fontWeight: '600' },
});
