/**
 * KYCScreen.tsx — 2026-12-06 (W55 tranche 3): real KYC status + document
 * submission. The endpoint takes a document URL (upload happens elsewhere);
 * the screen says so honestly instead of pretending to upload files.
 */
import React, { useCallback, useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, ActivityIndicator, ScrollView, StyleSheet } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { apiClient } from '../api/APIClient';

const DOC_TYPES = ['nin', 'bvn', 'passport', 'drivers_license', 'voters_card'];

export default function KYCScreen() {
  const [status, setStatus] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [docType, setDocType] = useState('nin');
  const [docUrl, setDocUrl] = useState('');
  const [selfieUrl, setSelfieUrl] = useState('');
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);

  const load = async () => {
    setError(null);
    try {
      const resp = await apiClient.getKYCStatus();
      setStatus(resp?.data ?? resp);
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load KYC status.');
    } finally {
      setLoading(false);
    }
  };

  useFocusEffect(useCallback(() => { setLoading(true); load(); }, []));

  const submit = async () => {
    if (!docUrl || sending) return;
    setSending(true);
    setError(null);
    setSent(false);
    try {
      await apiClient.submitKYCDocument({ type: docType, documentUrl: docUrl, selfieUrl: selfieUrl || undefined });
      setSent(true);
      setDocUrl('');
      setSelfieUrl('');
      await load();
    } catch (e: any) {
      setError(e?.message ?? 'Submission failed.');
    } finally {
      setSending(false);
    }
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={{ padding: 16 }}>
      {loading ? <ActivityIndicator color="#3b82f6" /> : (
        <View style={styles.card}>
          <Text style={styles.statusLabel}>Current status</Text>
          <Text style={styles.statusValue}>{status?.status ?? status?.tier ?? 'unknown'}</Text>
          {status?.tier != null && <Text style={styles.meta}>tier: {status.tier}</Text>}
        </View>
      )}
      {error && <Text style={styles.error}>{error}</Text>}
      <Text style={styles.section}>Submit a document</Text>
      <Text style={styles.hint}>
        Provide the URL of your already-uploaded document image. Direct file upload from the
        device is not available in this build.
      </Text>
      <View style={styles.chips}>
        {DOC_TYPES.map((t) => (
          <TouchableOpacity key={t} style={[styles.chip, docType === t && styles.chipActive]} onPress={() => setDocType(t)}>
            <Text style={docType === t ? styles.chipTextActive : styles.chipText}>{t}</Text>
          </TouchableOpacity>
        ))}
      </View>
      <TextInput style={styles.input} placeholder="Document URL" placeholderTextColor="#64748b"
        autoCapitalize="none" value={docUrl} onChangeText={setDocUrl} />
      <TextInput style={styles.input} placeholder="Selfie URL (optional)" placeholderTextColor="#64748b"
        autoCapitalize="none" value={selfieUrl} onChangeText={setSelfieUrl} />
      {sent && <Text style={styles.ok}>Document submitted for review.</Text>}
      <TouchableOpacity style={styles.primary} onPress={submit} disabled={sending || !docUrl}>
        {sending ? <ActivityIndicator color="#f8fafc" /> : <Text style={styles.primaryText}>Submit</Text>}
      </TouchableOpacity>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  card: { backgroundColor: '#1e293b', borderRadius: 12, padding: 20, marginBottom: 16 },
  statusLabel: { color: '#94a3b8', marginBottom: 6 },
  statusValue: { color: '#f8fafc', fontSize: 20, fontWeight: '700', textTransform: 'uppercase' },
  meta: { color: '#94a3b8', marginTop: 6 },
  error: { color: '#f87171', marginBottom: 12 },
  section: { color: '#f8fafc', fontSize: 16, fontWeight: '600', marginBottom: 8 },
  hint: { color: '#64748b', fontSize: 12, marginBottom: 12, lineHeight: 18 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: 12 },
  chip: { borderWidth: 1, borderColor: '#334155', borderRadius: 16, paddingHorizontal: 12, paddingVertical: 6, marginRight: 8, marginBottom: 6 },
  chipActive: { backgroundColor: '#3b82f6', borderColor: '#3b82f6' },
  chipText: { color: '#94a3b8' },
  chipTextActive: { color: '#f8fafc' },
  input: { backgroundColor: '#1e293b', color: '#f8fafc', borderRadius: 8, padding: 14, marginBottom: 12 },
  ok: { color: '#4ade80', marginBottom: 12 },
  primary: { backgroundColor: '#3b82f6', borderRadius: 8, padding: 16, alignItems: 'center' },
  primaryText: { color: '#f8fafc', fontSize: 16, fontWeight: '600' },
});
