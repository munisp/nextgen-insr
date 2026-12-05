/**
 * BeneficiaryManagementScreen.tsx — 2026-12-06 (W55 tranche 3): manage one
 * beneficiary (passed via route params from the real list). Delete calls the
 * real endpoint after explicit confirmation; send flow starts pre-filled.
 */
import React, { useState } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator, Alert, ScrollView, StyleSheet } from 'react-native';
import { useNavigation, useRoute } from '@react-navigation/native';
import { apiClient } from '../api/APIClient';

export default function BeneficiaryManagementScreen() {
  const navigation = useNavigation<any>();
  const route = useRoute<any>();
  const b: any = route.params?.beneficiary ?? {};
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const remove = () => {
    Alert.alert('Remove beneficiary', `Remove ${b.name ?? 'this beneficiary'}?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove',
        style: 'destructive',
        onPress: async () => {
          setBusy(true);
          setError(null);
          try {
            await apiClient.deleteBeneficiary(String(b.id));
            navigation.goBack();
          } catch (e: any) {
            setError(e?.message ?? 'Delete failed.');
          } finally {
            setBusy(false);
          }
        },
      },
    ]);
  };

  const row = (label: string, value: any) => (
    <View style={styles.row} key={label}>
      <Text style={styles.label}>{label}</Text>
      <Text style={styles.value}>{value != null && value !== '' ? String(value) : '—'}</Text>
    </View>
  );

  return (
    <ScrollView style={styles.container} contentContainerStyle={{ padding: 16 }}>
      <View style={styles.card}>
        {row('Name', b.name)}
        {row('Nickname', b.nickname)}
        {row('Account number', b.accountNumber)}
        {row('Bank', b.bankName ?? b.bankCode)}
      </View>
      {error && <Text style={styles.error}>{error}</Text>}
      <TouchableOpacity style={styles.primary}
        onPress={() => navigation.navigate('SendMoney', { beneficiaryId: String(b.id ?? '') })}>
        <Text style={styles.primaryText}>Send money</Text>
      </TouchableOpacity>
      <TouchableOpacity style={styles.danger} onPress={remove} disabled={busy}>
        {busy ? <ActivityIndicator color="#f8fafc" /> : <Text style={styles.primaryText}>Remove beneficiary</Text>}
      </TouchableOpacity>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  card: { backgroundColor: '#1e293b', borderRadius: 12, padding: 8, marginBottom: 16 },
  row: { flexDirection: 'row', justifyContent: 'space-between', padding: 12, borderBottomWidth: 1, borderBottomColor: '#0f172a' },
  label: { color: '#94a3b8' },
  value: { color: '#f8fafc', fontWeight: '600' },
  error: { color: '#f87171', marginBottom: 12 },
  primary: { backgroundColor: '#3b82f6', borderRadius: 8, padding: 16, alignItems: 'center', marginBottom: 12 },
  danger: { backgroundColor: '#b91c1c', borderRadius: 8, padding: 16, alignItems: 'center' },
  primaryText: { color: '#f8fafc', fontSize: 16, fontWeight: '600' },
});
