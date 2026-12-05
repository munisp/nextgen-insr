/**
 * RegisterScreen.tsx — 2026-12-06 (W53): account registration with BVN/NIN
 * (Nigerian KYC identifiers) followed by OTP verification. Both steps call the
 * real endpoints; errors are shown verbatim, nothing is auto-approved.
 */
import React, { useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, ActivityIndicator, ScrollView, StyleSheet } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { apiClient } from '../api/APIClient';

export default function RegisterScreen() {
  const navigation = useNavigation<any>();
  const [form, setForm] = useState({ phone: '', bvn: '', nin: '', firstName: '', lastName: '' });
  const [otp, setOtp] = useState('');
  const [stage, setStage] = useState<'form' | 'otp'>('form');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const set = (k: keyof typeof form) => (v: string) => setForm({ ...form, [k]: v });

  const submitForm = async () => {
    if (Object.values(form).some((v) => !v) || busy) return;
    setBusy(true);
    setError(null);
    try {
      await apiClient.register(form);
      setStage('otp');
    } catch (e: any) {
      setError(e?.message ?? 'Registration failed.');
    } finally {
      setBusy(false);
    }
  };

  const submitOtp = async () => {
    if (!otp || busy) return;
    setBusy(true);
    setError(null);
    try {
      const resp = await apiClient.verifyOTP(form.phone, otp);
      const token = resp?.token ?? resp?.data?.token;
      if (token) {
        await AsyncStorage.setItem('jwt_token', token);
        await apiClient.setToken(token);
        navigation.reset({ index: 0, routes: [{ name: 'Dashboard' }] });
      } else {
        navigation.navigate('Login');
      }
    } catch (e: any) {
      setError(e?.message ?? 'OTP verification failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={{ padding: 24, justifyContent: 'center', flexGrow: 1 }}>
      {stage === 'form' ? (
        <>
          <Text style={styles.title}>Create your account</Text>
          <TextInput style={styles.input} placeholder="First name" placeholderTextColor="#64748b" value={form.firstName} onChangeText={set('firstName')} />
          <TextInput style={styles.input} placeholder="Last name" placeholderTextColor="#64748b" value={form.lastName} onChangeText={set('lastName')} />
          <TextInput style={styles.input} placeholder="Phone number" placeholderTextColor="#64748b" keyboardType="phone-pad" value={form.phone} onChangeText={set('phone')} />
          <TextInput style={styles.input} placeholder="BVN" placeholderTextColor="#64748b" keyboardType="number-pad" value={form.bvn} onChangeText={set('bvn')} maxLength={11} />
          <TextInput style={styles.input} placeholder="NIN" placeholderTextColor="#64748b" keyboardType="number-pad" value={form.nin} onChangeText={set('nin')} maxLength={11} />
          {error && <Text style={styles.error}>{error}</Text>}
          <TouchableOpacity style={styles.primary} onPress={submitForm} disabled={busy}>
            {busy ? <ActivityIndicator color="#f8fafc" /> : <Text style={styles.primaryText}>Register</Text>}
          </TouchableOpacity>
          <TouchableOpacity onPress={() => navigation.navigate('Login')}>
            <Text style={styles.link}>Already registered? Log in</Text>
          </TouchableOpacity>
        </>
      ) : (
        <>
          <Text style={styles.title}>Verify your phone</Text>
          <Text style={styles.body}>Enter the OTP sent to {form.phone}.</Text>
          <TextInput style={styles.input} placeholder="OTP" placeholderTextColor="#64748b"
            keyboardType="number-pad" value={otp} onChangeText={setOtp} maxLength={6} />
          {error && <Text style={styles.error}>{error}</Text>}
          <TouchableOpacity style={styles.primary} onPress={submitOtp} disabled={busy}>
            {busy ? <ActivityIndicator color="#f8fafc" /> : <Text style={styles.primaryText}>Verify</Text>}
          </TouchableOpacity>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  title: { color: '#f8fafc', fontSize: 24, fontWeight: '700', marginBottom: 24 },
  body: { color: '#94a3b8', marginBottom: 16 },
  input: { backgroundColor: '#1e293b', color: '#f8fafc', borderRadius: 8, padding: 14, marginBottom: 12 },
  error: { color: '#f87171', marginBottom: 12 },
  primary: { backgroundColor: '#3b82f6', borderRadius: 8, padding: 16, alignItems: 'center', marginBottom: 12 },
  primaryText: { color: '#f8fafc', fontSize: 16, fontWeight: '600' },
  link: { color: '#3b82f6', textAlign: 'center', padding: 8 },
});
