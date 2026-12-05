/**
 * ProfileScreen.tsx — 2026-12-06 (W54 tranche 2): view/edit profile via the
 * real /profile endpoints. Server errors shown verbatim; saving calls
 * updateProfile and reloads from the server (never trusts local echo).
 */
import React, { useCallback, useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, ActivityIndicator, ScrollView, StyleSheet } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { apiClient } from '../api/APIClient';

export default function ProfileScreen() {
  const [profile, setProfile] = useState<any>(null);
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [email, setEmail] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const load = async () => {
    setError(null);
    try {
      const resp = await apiClient.getProfile();
      const p = resp?.data ?? resp;
      setProfile(p);
      setFirstName(p?.firstName ?? '');
      setLastName(p?.lastName ?? '');
      setEmail(p?.email ?? '');
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load profile.');
    } finally {
      setLoading(false);
    }
  };

  useFocusEffect(useCallback(() => { setLoading(true); load(); }, []));

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      await apiClient.updateProfile({ firstName, lastName, email });
      await load();
      setSaved(true);
    } catch (e: any) {
      setError(e?.message ?? 'Save failed.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={{ padding: 16 }}>
      {loading ? <ActivityIndicator color="#3b82f6" /> : (
        <>
          {profile?.phone && <Text style={styles.readonly}>Phone: {profile.phone}</Text>}
          {profile?.kycTier != null && <Text style={styles.readonly}>KYC tier: {profile.kycTier}</Text>}
          <TextInput style={styles.input} placeholder="First name" placeholderTextColor="#64748b" value={firstName} onChangeText={setFirstName} />
          <TextInput style={styles.input} placeholder="Last name" placeholderTextColor="#64748b" value={lastName} onChangeText={setLastName} />
          <TextInput style={styles.input} placeholder="Email" placeholderTextColor="#64748b" keyboardType="email-address" value={email} onChangeText={setEmail} />
          {error && <Text style={styles.error}>{error}</Text>}
          {saved && <Text style={styles.ok}>Saved.</Text>}
          <TouchableOpacity style={styles.primary} onPress={save} disabled={saving}>
            {saving ? <ActivityIndicator color="#f8fafc" /> : <Text style={styles.primaryText}>Save changes</Text>}
          </TouchableOpacity>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  readonly: { color: '#94a3b8', marginBottom: 8 },
  input: { backgroundColor: '#1e293b', color: '#f8fafc', borderRadius: 8, padding: 14, marginBottom: 12 },
  error: { color: '#f87171', marginBottom: 12 },
  ok: { color: '#4ade80', marginBottom: 12 },
  primary: { backgroundColor: '#3b82f6', borderRadius: 8, padding: 16, alignItems: 'center' },
  primaryText: { color: '#f8fafc', fontSize: 16, fontWeight: '600' },
});
