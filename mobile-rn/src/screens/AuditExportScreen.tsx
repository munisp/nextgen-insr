/**
 * AuditExportScreen.tsx — 2026-12-06 (W55 tranche 3): audit-log export via
 * the real /audit endpoints — preview count first, then export, plus recent
 * export history. No fabricated counts or download links.
 */
import React, { useCallback, useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, ActivityIndicator, ScrollView, StyleSheet } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { apiClient } from '../api/APIClient';

const FORMATS = ['csv', 'json'];

export default function AuditExportScreen() {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [format, setFormat] = useState('csv');
  const [preview, setPreview] = useState<any>(null);
  const [exports, setExports] = useState<any[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);

  const loadExports = async () => {
    try {
      const resp = await apiClient.getRecentExports();
      const list = resp?.data?.exports ?? resp?.exports ?? resp?.data ?? [];
      setExports(Array.isArray(list) ? list : []);
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load export history.');
    }
  };

  useFocusEffect(useCallback(() => { loadExports(); }, []));

  const filters = () => ({ from: from || undefined, to: to || undefined });

  const runPreview = async () => {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const resp = await apiClient.getAuditExportPreview(filters());
      setPreview(resp?.data ?? resp);
    } catch (e: any) {
      setError(e?.message ?? 'Preview failed.');
    } finally {
      setBusy(false);
    }
  };

  const runExport = async () => {
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const resp = await apiClient.exportAuditLog(format, filters());
      const r = resp?.data ?? resp;
      setResult(r?.downloadUrl ? `Export ready: ${r.downloadUrl}` : 'Export submitted.');
      await loadExports();
    } catch (e: any) {
      setError(e?.message ?? 'Export failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={{ padding: 16 }}>
      <TextInput style={styles.input} placeholder="From date (ISO, optional)" placeholderTextColor="#64748b" autoCapitalize="none" value={from} onChangeText={setFrom} />
      <TextInput style={styles.input} placeholder="To date (ISO, optional)" placeholderTextColor="#64748b" autoCapitalize="none" value={to} onChangeText={setTo} />
      <View style={styles.chips}>
        {FORMATS.map((f) => (
          <TouchableOpacity key={f} style={[styles.chip, format === f && styles.chipActive]} onPress={() => setFormat(f)}>
            <Text style={format === f ? styles.chipTextActive : styles.chipText}>{f}</Text>
          </TouchableOpacity>
        ))}
      </View>
      <TouchableOpacity style={styles.secondary} onPress={runPreview} disabled={busy}>
        <Text style={styles.secondaryText}>Preview</Text>
      </TouchableOpacity>
      {preview && (
        <Text style={styles.preview}>
          {preview.count != null ? `${preview.count} entries match.` : JSON.stringify(preview)}
        </Text>
      )}
      <TouchableOpacity style={styles.primary} onPress={runExport} disabled={busy}>
        {busy ? <ActivityIndicator color="#f8fafc" /> : <Text style={styles.primaryText}>Export {format}</Text>}
      </TouchableOpacity>
      {error && <Text style={styles.error}>{error}</Text>}
      {result && <Text style={styles.ok} selectable>{result}</Text>}
      <Text style={styles.section}>Recent exports</Text>
      {exports.length === 0 && <Text style={styles.empty}>No recent exports.</Text>}
      {exports.map((x, i) => (
        <View key={x.id ?? i} style={styles.row}>
          <Text style={styles.rowTitle}>{x.format ?? 'export'} · {x.status ?? ''}</Text>
          <Text style={styles.rowMeta}>{x.createdAt ?? x.created_at ?? ''}</Text>
        </View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  input: { backgroundColor: '#1e293b', color: '#f8fafc', borderRadius: 8, padding: 14, marginBottom: 12 },
  chips: { flexDirection: 'row', marginBottom: 12 },
  chip: { borderWidth: 1, borderColor: '#334155', borderRadius: 16, paddingHorizontal: 14, paddingVertical: 6, marginRight: 8 },
  chipActive: { backgroundColor: '#3b82f6', borderColor: '#3b82f6' },
  chipText: { color: '#94a3b8' },
  chipTextActive: { color: '#f8fafc' },
  secondary: { borderWidth: 1, borderColor: '#3b82f6', borderRadius: 8, padding: 14, alignItems: 'center', marginBottom: 12 },
  secondaryText: { color: '#3b82f6', fontWeight: '600' },
  preview: { color: '#94a3b8', marginBottom: 12 },
  primary: { backgroundColor: '#3b82f6', borderRadius: 8, padding: 16, alignItems: 'center' },
  primaryText: { color: '#f8fafc', fontSize: 16, fontWeight: '600' },
  error: { color: '#f87171', marginTop: 12 },
  ok: { color: '#4ade80', marginTop: 12 },
  section: { color: '#94a3b8', fontSize: 14, fontWeight: '600', marginTop: 24, marginBottom: 8 },
  empty: { color: '#64748b' },
  row: { backgroundColor: '#1e293b', borderRadius: 8, padding: 16, marginBottom: 8 },
  rowTitle: { color: '#f8fafc', fontWeight: '600', marginBottom: 4 },
  rowMeta: { color: '#94a3b8', fontSize: 12 },
});
