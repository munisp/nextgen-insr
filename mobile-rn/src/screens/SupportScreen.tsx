/**
 * SupportScreen.tsx — 2026-12-06 (W54 tranche 2): real support tickets.
 * Lists existing tickets and creates new ones via the /support endpoints;
 * errors shown verbatim, no fake ticket IDs.
 */
import React, { useCallback, useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, ActivityIndicator, FlatList, StyleSheet } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { apiClient } from '../api/APIClient';

const CATEGORIES = ['transfer', 'account', 'kyc', 'card', 'other'];

export default function SupportScreen() {
  const [tickets, setTickets] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [composing, setComposing] = useState(false);
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [category, setCategory] = useState('transfer');
  const [sending, setSending] = useState(false);

  const load = async () => {
    setError(null);
    try {
      const resp = await apiClient.getSupportTickets();
      const list = resp?.data?.tickets ?? resp?.tickets ?? resp?.data ?? [];
      setTickets(Array.isArray(list) ? list : []);
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load tickets.');
    } finally {
      setLoading(false);
    }
  };

  useFocusEffect(useCallback(() => { setLoading(true); load(); }, []));

  const create = async () => {
    if (!subject || !message || sending) return;
    setSending(true);
    setError(null);
    try {
      await apiClient.createSupportTicket({ subject, message, category });
      setSubject('');
      setMessage('');
      setComposing(false);
      await load();
    } catch (e: any) {
      setError(e?.message ?? 'Failed to create ticket.');
    } finally {
      setSending(false);
    }
  };

  return (
    <View style={styles.container}>
      {error && <Text style={styles.error}>{error}</Text>}
      {composing ? (
        <View style={{ padding: 16 }}>
          <Text style={styles.section}>Category</Text>
          <View style={styles.chips}>
            {CATEGORIES.map((c) => (
              <TouchableOpacity key={c} style={[styles.chip, category === c && styles.chipActive]} onPress={() => setCategory(c)}>
                <Text style={category === c ? styles.chipTextActive : styles.chipText}>{c}</Text>
              </TouchableOpacity>
            ))}
          </View>
          <TextInput style={styles.input} placeholder="Subject" placeholderTextColor="#64748b" value={subject} onChangeText={setSubject} />
          <TextInput style={[styles.input, { height: 120 }]} placeholder="Describe the issue" placeholderTextColor="#64748b"
            multiline value={message} onChangeText={setMessage} />
          <TouchableOpacity style={styles.primary} onPress={create} disabled={sending}>
            {sending ? <ActivityIndicator color="#f8fafc" /> : <Text style={styles.primaryText}>Submit ticket</Text>}
          </TouchableOpacity>
          <TouchableOpacity onPress={() => setComposing(false)}>
            <Text style={styles.link}>Cancel</Text>
          </TouchableOpacity>
        </View>
      ) : (
        <>
          <TouchableOpacity style={styles.primaryWrap} onPress={() => setComposing(true)}>
            <Text style={styles.primaryText}>+ New ticket</Text>
          </TouchableOpacity>
          {loading ? <ActivityIndicator color="#3b82f6" style={{ marginTop: 24 }} /> : (
            <FlatList
              data={tickets}
              keyExtractor={(t, i) => String(t.id ?? i)}
              contentContainerStyle={{ padding: 16 }}
              ListEmptyComponent={<Text style={styles.empty}>No support tickets yet.</Text>}
              renderItem={({ item }) => (
                <View style={styles.row}>
                  <Text style={styles.rowTitle}>{item.subject ?? 'Ticket'}</Text>
                  <Text style={styles.rowMeta}>{item.category ?? ''} · {item.status ?? 'open'}</Text>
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
  section: { color: '#94a3b8', fontSize: 14, fontWeight: '600', marginBottom: 8 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: 12 },
  chip: { borderWidth: 1, borderColor: '#334155', borderRadius: 16, paddingHorizontal: 12, paddingVertical: 6, marginRight: 8, marginBottom: 8 },
  chipActive: { backgroundColor: '#3b82f6', borderColor: '#3b82f6' },
  chipText: { color: '#94a3b8' },
  chipTextActive: { color: '#f8fafc' },
  input: { backgroundColor: '#1e293b', color: '#f8fafc', borderRadius: 8, padding: 14, marginBottom: 12 },
  error: { color: '#f87171', padding: 16 },
  primary: { backgroundColor: '#3b82f6', borderRadius: 8, padding: 16, alignItems: 'center' },
  primaryWrap: { backgroundColor: '#3b82f6', borderRadius: 8, padding: 16, alignItems: 'center', margin: 16 },
  primaryText: { color: '#f8fafc', fontSize: 16, fontWeight: '600' },
  link: { color: '#3b82f6', textAlign: 'center', padding: 12 },
  empty: { color: '#64748b', textAlign: 'center', marginTop: 48 },
  row: { backgroundColor: '#1e293b', borderRadius: 8, padding: 16, marginBottom: 8 },
  rowTitle: { color: '#f8fafc', fontWeight: '600', marginBottom: 4 },
  rowMeta: { color: '#94a3b8', fontSize: 12 },
});
