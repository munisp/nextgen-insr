/**
 * NotificationPreferencesScreen.tsx — 2026-12-06 (W55 tranche 3): real
 * notification preference toggles + test notification. Only the channels the
 * server returns are rendered — unknown channels are never invented.
 */
import React, { useCallback, useState } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator, Switch, ScrollView, StyleSheet } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { apiClient } from '../api/APIClient';

const KNOWN_CHANNELS = ['push', 'sms', 'email', 'whatsapp'];

export default function NotificationPreferencesScreen() {
  const [prefs, setPrefs] = useState<Record<string, any>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const load = async () => {
    setError(null);
    try {
      const resp = await apiClient.getNotificationPreferences();
      setPrefs(resp?.data ?? resp ?? {});
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load preferences.');
    } finally {
      setLoading(false);
    }
  };

  useFocusEffect(useCallback(() => { setLoading(true); load(); }, []));

  const toggle = async (channel: string, value: boolean) => {
    const next = { ...prefs, [channel]: value };
    setPrefs(next);
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      await apiClient.updateNotificationPreferences({ [channel]: value });
    } catch (e: any) {
      setPrefs(prefs); // revert on failure
      setError(e?.message ?? 'Save failed.');
    } finally {
      setSaving(false);
    }
  };

  const sendTest = async () => {
    setError(null);
    setMessage(null);
    try {
      await apiClient.sendTestNotification();
      setMessage('Test notification sent.');
    } catch (e: any) {
      setError(e?.message ?? 'Test failed.');
    }
  };

  const channels = KNOWN_CHANNELS.filter((c) => c in prefs);

  return (
    <ScrollView style={styles.container} contentContainerStyle={{ padding: 16 }}>
      {loading ? <ActivityIndicator color="#3b82f6" /> : (
        <>
          {channels.length === 0 && (
            <Text style={styles.empty}>The server returned no preference channels.</Text>
          )}
          {channels.map((c) => (
            <View key={c} style={styles.row}>
              <Text style={styles.rowTitle}>{c}</Text>
              <Switch value={!!prefs[c]} onValueChange={(v) => toggle(c, v)} disabled={saving}
                trackColor={{ true: '#3b82f6', false: '#334155' }} thumbColor="#f8fafc" />
            </View>
          ))}
          {error && <Text style={styles.error}>{error}</Text>}
          {message && <Text style={styles.ok}>{message}</Text>}
          <TouchableOpacity style={styles.primary} onPress={sendTest}>
            <Text style={styles.primaryText}>Send test notification</Text>
          </TouchableOpacity>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  empty: { color: '#64748b', textAlign: 'center', marginTop: 48 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', backgroundColor: '#1e293b', borderRadius: 8, padding: 16, marginBottom: 8 },
  rowTitle: { color: '#f8fafc', fontWeight: '600', textTransform: 'capitalize' },
  error: { color: '#f87171', marginVertical: 8 },
  ok: { color: '#4ade80', marginVertical: 8 },
  primary: { backgroundColor: '#3b82f6', borderRadius: 8, padding: 16, alignItems: 'center', marginTop: 8 },
  primaryText: { color: '#f8fafc', fontSize: 16, fontWeight: '600' },
});
