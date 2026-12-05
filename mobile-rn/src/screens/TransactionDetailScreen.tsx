/**
 * TransactionDetailScreen.tsx — 2026-12-06 (W54 tranche 2): single
 * transaction from the real /transactions/{id} endpoint. All fields rendered
 * from the response; unknown/absent fields render as "—", never invented.
 */
import React, { useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator, ScrollView, StyleSheet } from 'react-native';
import { useNavigation, useRoute } from '@react-navigation/native';
import { apiClient } from '../api/APIClient';

export default function TransactionDetailScreen() {
  const navigation = useNavigation<any>();
  const route = useRoute<any>();
  const transactionId: string = route.params?.transactionId;
  const [tx, setTx] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const resp = await apiClient.getTransactionDetail(transactionId);
        setTx(resp?.data ?? resp);
      } catch (e: any) {
        setError(e?.message ?? 'Failed to load transaction.');
      } finally {
        setLoading(false);
      }
    })();
  }, [transactionId]);

  const field = (label: string, value: any) => (
    <View style={styles.fieldRow} key={label}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <Text style={styles.fieldValue}>{value != null && value !== '' ? String(value) : '—'}</Text>
    </View>
  );

  return (
    <ScrollView style={styles.container} contentContainerStyle={{ padding: 16 }}>
      {loading ? <ActivityIndicator color="#3b82f6" style={{ marginTop: 24 }} /> : error ? (
        <Text style={styles.error}>{error}</Text>
      ) : (
        <>
          <View style={styles.amountCard}>
            <Text style={styles.amount}>₦{Number(tx?.amount ?? 0).toLocaleString()}</Text>
            <Text style={styles.status}>{tx?.status ?? 'unknown'}</Text>
          </View>
          {field('Reference', tx?.reference)}
          {field('Type', tx?.type)}
          {field('Narration', tx?.narration)}
          {field('Recipient', tx?.recipientName ?? tx?.toAccount)}
          {field('Fee', tx?.fee != null ? `₦${Number(tx.fee).toLocaleString()}` : null)}
          {field('Exchange rate', tx?.rate)}
          {field('Created', tx?.createdAt ?? tx?.created_at)}
          {field('Completed', tx?.completedAt ?? tx?.completed_at)}
          <TouchableOpacity style={styles.primary}
            onPress={() => navigation.navigate('TransferTracking', { transactionId })}>
            <Text style={styles.primaryText}>Track transfer</Text>
          </TouchableOpacity>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  error: { color: '#f87171', textAlign: 'center', marginTop: 48 },
  amountCard: { backgroundColor: '#1e293b', borderRadius: 12, padding: 24, alignItems: 'center', marginBottom: 16 },
  amount: { color: '#f8fafc', fontSize: 32, fontWeight: '700' },
  status: { color: '#94a3b8', marginTop: 8, textTransform: 'uppercase', fontSize: 12 },
  fieldRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#1e293b' },
  fieldLabel: { color: '#94a3b8' },
  fieldValue: { color: '#f8fafc', maxWidth: '60%', textAlign: 'right' },
  primary: { backgroundColor: '#3b82f6', borderRadius: 8, padding: 16, alignItems: 'center', marginTop: 24 },
  primaryText: { color: '#f8fafc', fontSize: 16, fontWeight: '600' },
});
