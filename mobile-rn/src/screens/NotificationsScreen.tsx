/**
 * NotificationsScreen.tsx — 2026-12-06 (W54 tranche 2): real notification
 * feed with mark-read / mark-all-read. Empty and error states are honest.
 */
import React, { useCallback, useState } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator, FlatList, StyleSheet } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { apiClient } from '../api/APIClient';

export default function NotificationsScreen() {
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async () => {
    setError(null);
    try {
      const resp = await apiClient.getNotifications(1);
      const list = resp?.data?.notifications ?? resp?.notifications ?? resp?.data ?? [];
      setItems(Array.isArray(list) ? list : []);
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load notifications.');
    } finally {
      setLoading(false);
    }
  };

  useFocusEffect(useCallback(() => { setLoading(true); load(); }, []));

  const markRead = async (id: string) => {
    try {
      await apiClient.markNotificationRead(id);
      setItems((prev) => prev.map((n) => (String(n.id) === id ? { ...n, read: true } : n)));
    } catch (e: any) {
      setError(e?.message ?? 'Failed to mark read.');
    }
  };

  const markAll = async () => {
    try {
      await apiClient.markAllNotificationsRead();
      setItems((prev) => prev.map((n) => ({ ...n, read: true })));
    } catch (e: any) {
      setError(e?.message ?? 'Failed to mark all read.');
    }
  };

  return (
    <View style={styles.container}>
      {items.length > 0 && (
        <TouchableOpacity style={styles.markAll} onPress={markAll}>
          <Text style={styles.markAllText}>Mark all read</Text>
        </TouchableOpacity>
      )}
      {error && <Text style={styles.error}>{error}</Text>}
      {loading ? <ActivityIndicator color="#3b82f6" style={{ marginTop: 24 }} /> : (
        <FlatList
          data={items}
          keyExtractor={(n, i) => String(n.id ?? i)}
          contentContainerStyle={{ padding: 16 }}
          ListEmptyComponent={<Text style={styles.empty}>No notifications.</Text>}
          renderItem={({ item }) => (
            <TouchableOpacity
              style={[styles.row, !item.read && styles.rowUnread]}
              onPress={() => item.id && !item.read && markRead(String(item.id))}
            >
              <Text style={styles.rowTitle}>{item.title ?? 'Notification'}</Text>
              <Text style={styles.rowBody}>{item.body ?? item.message ?? ''}</Text>
              <Text style={styles.rowTime}>{item.createdAt ?? item.created_at ?? ''}</Text>
            </TouchableOpacity>
          )}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  markAll: { alignSelf: 'flex-end', padding: 12 },
  markAllText: { color: '#3b82f6' },
  error: { color: '#f87171', paddingHorizontal: 16 },
  empty: { color: '#64748b', textAlign: 'center', marginTop: 48 },
  row: { backgroundColor: '#1e293b', borderRadius: 8, padding: 16, marginBottom: 8 },
  rowUnread: { borderLeftWidth: 3, borderLeftColor: '#3b82f6' },
  rowTitle: { color: '#f8fafc', fontWeight: '600', marginBottom: 4 },
  rowBody: { color: '#94a3b8', fontSize: 13 },
  rowTime: { color: '#64748b', fontSize: 11, marginTop: 6 },
});
