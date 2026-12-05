/**
 * BeneficiaryListScreen.tsx — 2026-12-06 (W55 tranche 3): saved beneficiaries
 * from the real /beneficiaries endpoint. Tap a row to manage it.
 */
import React, { useCallback, useState } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator, FlatList, StyleSheet } from 'react-native';
import { useNavigation, useFocusEffect } from '@react-navigation/native';
import { apiClient } from '../api/APIClient';

export default function BeneficiaryListScreen() {
  const navigation = useNavigation<any>();
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setError(null);
    try {
      const resp = await apiClient.getBeneficiaries();
      const list = resp?.data?.beneficiaries ?? resp?.beneficiaries ?? resp?.data ?? [];
      setItems(Array.isArray(list) ? list : []);
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load beneficiaries.');
    } finally {
      setLoading(false);
    }
  };

  useFocusEffect(useCallback(() => { setLoading(true); load(); }, []));

  return (
    <View style={styles.container}>
      {error && <Text style={styles.error}>{error}</Text>}
      {loading ? <ActivityIndicator color="#3b82f6" style={{ marginTop: 24 }} /> : (
        <FlatList
          data={items}
          keyExtractor={(b, i) => String(b.id ?? i)}
          contentContainerStyle={{ padding: 16 }}
          ListEmptyComponent={<Text style={styles.empty}>No beneficiaries saved yet.</Text>}
          renderItem={({ item }) => (
            <TouchableOpacity style={styles.row}
              onPress={() => navigation.navigate('BeneficiaryManagement', { beneficiary: item })}>
              <View style={{ flex: 1 }}>
                <Text style={styles.rowTitle}>{item.name ?? item.nickname ?? 'Beneficiary'}</Text>
                <Text style={styles.rowMeta}>{item.accountNumber ?? ''} · {item.bankCode ?? item.bankName ?? ''}</Text>
              </View>
              <Text style={styles.chev}>›</Text>
            </TouchableOpacity>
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
  row: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#1e293b', borderRadius: 8, padding: 16, marginBottom: 8 },
  rowTitle: { color: '#f8fafc', fontWeight: '600', marginBottom: 4 },
  rowMeta: { color: '#94a3b8', fontSize: 12 },
  chev: { color: '#3b82f6', fontSize: 24, marginLeft: 8 },
});
