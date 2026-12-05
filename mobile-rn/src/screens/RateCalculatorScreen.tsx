/**
 * RateCalculatorScreen.tsx — 2026-12-06 (W55 tranche 3): converts an amount
 * using the REAL server rate (/rates/convert). Never computes from a guessed
 * rate; if the convert endpoint fails the error is shown verbatim.
 */
import React, { useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, ActivityIndicator, ScrollView, StyleSheet } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import { apiClient } from '../api/APIClient';

const CURRENCIES = ['NGN', 'USD', 'GBP', 'EUR', 'CAD'];

export default function RateCalculatorScreen() {
  const navigation = useNavigation<any>();
  const [from, setFrom] = useState('USD');
  const [to, setTo] = useState('NGN');
  const [amount, setAmount] = useState('');
  const [result, setResult] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const convert = async () => {
    const amt = Number(amount);
    if (!amt || amt <= 0 || busy) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const resp = await apiClient.convertCurrency(from, to, amt);
      setResult(resp?.data ?? resp);
    } catch (e: any) {
      setError(e?.message ?? 'Conversion failed.');
    } finally {
      setBusy(false);
    }
  };

  const picker = (value: string, set: (v: string) => void) => (
    <View style={styles.chips}>
      {CURRENCIES.map((c) => (
        <TouchableOpacity key={c} style={[styles.chip, value === c && styles.chipActive]} onPress={() => set(c)}>
          <Text style={value === c ? styles.chipTextActive : styles.chipText}>{c}</Text>
        </TouchableOpacity>
      ))}
    </View>
  );

  return (
    <ScrollView style={styles.container} contentContainerStyle={{ padding: 16 }}>
      <Text style={styles.label}>From</Text>
      {picker(from, setFrom)}
      <Text style={styles.label}>To</Text>
      {picker(to, setTo)}
      <TextInput style={styles.input} placeholder="Amount" placeholderTextColor="#64748b"
        keyboardType="decimal-pad" value={amount} onChangeText={setAmount} />
      <TouchableOpacity style={styles.primary} onPress={convert} disabled={busy}>
        {busy ? <ActivityIndicator color="#f8fafc" /> : <Text style={styles.primaryText}>Convert</Text>}
      </TouchableOpacity>
      {error && <Text style={styles.error}>{error}</Text>}
      {result && (
        <View style={styles.resultCard}>
          <Text style={styles.resultAmount}>
            {result.converted != null ? Number(result.converted).toLocaleString(undefined, { maximumFractionDigits: 2 }) : '—'} {to}
          </Text>
          {result.rate != null && <Text style={styles.resultRate}>Rate: {result.rate}</Text>}
          <TouchableOpacity style={styles.lockBtn}
            onPress={() => navigation.navigate('RateLock', { fromCurrency: from, toCurrency: to, amount: Number(amount) })}>
            <Text style={styles.primaryText}>Lock this rate</Text>
          </TouchableOpacity>
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  label: { color: '#94a3b8', marginBottom: 8, marginTop: 8 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: 8 },
  chip: { borderWidth: 1, borderColor: '#334155', borderRadius: 16, paddingHorizontal: 12, paddingVertical: 6, marginRight: 8, marginBottom: 6 },
  chipActive: { backgroundColor: '#3b82f6', borderColor: '#3b82f6' },
  chipText: { color: '#94a3b8' },
  chipTextActive: { color: '#f8fafc' },
  input: { backgroundColor: '#1e293b', color: '#f8fafc', borderRadius: 8, padding: 14, marginTop: 8, marginBottom: 12 },
  primary: { backgroundColor: '#3b82f6', borderRadius: 8, padding: 16, alignItems: 'center' },
  primaryText: { color: '#f8fafc', fontSize: 16, fontWeight: '600' },
  error: { color: '#f87171', marginTop: 12 },
  resultCard: { backgroundColor: '#1e293b', borderRadius: 12, padding: 24, alignItems: 'center', marginTop: 16 },
  resultAmount: { color: '#f8fafc', fontSize: 28, fontWeight: '700' },
  resultRate: { color: '#94a3b8', marginTop: 8 },
  lockBtn: { backgroundColor: '#3b82f6', borderRadius: 8, padding: 14, alignItems: 'center', marginTop: 16, alignSelf: 'stretch' },
});
