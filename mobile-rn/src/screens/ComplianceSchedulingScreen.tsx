/**
 * ComplianceSchedulingScreen.tsx — 2026-12-06 (W55 tranche 3): compliance
 * schedule list + create, real /compliance/schedules endpoints. Failures
 * verbatim; no fabricated schedules.
 */
import React, { useCallback, useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, ActivityIndicator, FlatList, StyleSheet } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { apiClient } from '../api/APIClient';

export default function ComplianceSchedulingScreen() {
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [composing, setComposing] = useState(false);
  const [name, setName] = useState('');
  const [frequency, setFrequency] = useState('');
  const [nextRun, setNextRun] = useState('');
  const [sending, setSending] = useState(false);

  const load = async () => {
    setError(null);
    try {
      const resp = await apiClient.getComplianceSchedules();
      const list = resp?.data?.schedules ?? resp?.schedules ?? resp?.data ?? [];
      setItems(Array.isArray(list) ? list : []);
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load schedules.');
    } finally {
      setLoading(false);
    }
  };

  useFocusEffect(useCallback(() => { setLoading(true); load(); }, []));

  const create = async () => {
    if (!name || !frequency || sending) return;
    setSending(true);
    setError(null);
    try {
      await apiClient.createComplianceSchedule({ name, frequency, nextRun: nextRun || undefined });
      setName('');
      setFrequency('');
      setNextRun('');
      setComposing(false);
      await load();
    } catch (e: any) {
      setError(e?.message ?? 'Create failed.');
    } finally {
      setSending(false);
    }
  };

  return (
    <View style={styles.container}>
      {error && <Text style={styles.error}>{error}</Text>}
      {composing ? (
        <View style={{ padding: 16 }}>
          <TextInput style={styles.input} placeholder="Schedule name" placeholderTextColor="#64748b" value={name} onChangeText={setName} />
          <TextInput style={styles.input} placeholder="Frequency (e.g. weekly, monthly)" placeholderTextColor="#64748b" value={frequency} onChangeText={setFrequency} />
          <TextInput style={styles.input} placeholder="Next run date (ISO, optional)" placeholderTextColor="#64748b" autoCapitalize="none" value={nextRun} onChangeText={setNextRun} />
          <TouchableOpacity style={styles.primary} onPress={create} disabled={sending}>
            {sending ? <ActivityIndicator color="#f8fafc" /> : <Text style={styles.primaryText}>Create schedule</Text>}
          </TouchableOpacity>
          <TouchableOpacity onPress={() => setComposing(false)}>
            <Text style={styles.link}>Cancel</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <>
          <TouchableOpacity style={styles.primaryWrap} onPress={() => setComposing(true)}>
            <Text style={styles.primaryText}>+ New schedule</Text>
          </TouchableOpacity>
          {loading ? <ActivityIndicator color="#3b82f6" style={{ marginTop: 24 }} /> : (
            <FlatList
              data={items}
              keyExtractor={(s, i) => String(s.id ?? i)}
              contentContainerStyle={{ padding: 16 }}
              ListEmptyComponent={<Text style={styles.empty}>No compliance schedules.</Text>}
              renderItem={({ item }) => (
                <View style={styles.row}>
                  <Text style={styles.rowTitle}>{item.name ?? 'Schedule'}</Text>
                  <Text style={styles.rowMeta}>{item.frequency ?? ''}{item.nextRun ? ` · next: ${item.nextRun}` : ''}</Text>
                </View>
              )}
            />
          )}
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  error: { color: '#f87171', padding: 16 },
  input: { backgroundColor: '#1e293b', color: '#f8fafc', borderRadius: 8, padding: 14, marginBottom: 12 },
  primary: { backgroundColor: '#3b82f6', borderRadius: 8, padding: 16, alignItems: 'center' },
  primaryWrap: { backgroundColor: '#3b82f6', borderRadius: 8, padding: 16, alignItems: 'center', margin: 16 },
  primaryText: { color: '#f8fafc', fontSize: 16, fontWeight: '600' },
  link: { color: '#3b82f6', textAlign: 'center', padding: 12 },
  empty: { color: '#64748b', textAlign: 'center', marginTop: 48 },
  row: { backgroundColor: '#1e293b', borderRadius: 8, padding: 16, marginBottom: 8 },
  rowTitle: { color: '#f8fafc', fontWeight: '600', marginBottom: 4 },
  rowMeta: { color: '#94a3b8', fontSize: 12 },
});
