/**
 * LoginScreen.tsx — 2026-12-06 (W53): phone + PIN login against the real
 * /auth/login endpoint. Server errors are shown verbatim; the JWT is stored
 * under the same AsyncStorage key the root navigator checks.
 */
import React, { useState } from 'react';
import { View, Text, TextInput, TouchableOpacity, ActivityIndicator, StyleSheet } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { apiClient } from '../api/APIClient';

export default function LoginScreen() {
  const navigation = useNavigation<any>();
  const [phone, setPhone] = useState('');
  const [pin, setPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (!phone || !pin || busy) return;
    setBusy(true);
    setError(null);
    try {
      const resp = await apiClient.login(phone, pin);
      const token = resp?.token ?? resp?.data?.token;
      if (!token) throw new Error('Login response did not include a token.');
      await AsyncStorage.setItem('jwt_token', token);
      await apiClient.setToken(token);
      navigation.reset({ index: 0, routes: [{ name: 'Dashboard' }] });
    } catch (e: any) {
      setError(e?.message ?? 'Login failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.container}>
      <Text style={styles.title}>Welcome back</Text>
      <TextInput style={styles.input} placeholder="Phone number" placeholderTextColor="#64748b"
        keyboardType="phone-pad" value={phone} onChangeText={setPhone} />
      <TextInput style={styles.input} placeholder="PIN" placeholderTextColor="#64748b"
        keyboardType="number-pad" secureTextEntry value={pin} onChangeText={setPin} maxLength={6} />
      {error && <Text style={styles.error}>{error}</Text>}
      <TouchableOpacity style={styles.primary} onPress={submit} disabled={busy}>
        {busy ? <ActivityIndicator color="#f8fafc" /> : <Text style={styles.primaryText}>Log in</Text>}
      </TouchableOpacity>
      <TouchableOpacity onPress={() => navigation.navigate('Register')}>
        <Text style={styles.link}>No account yet? Register</Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a', justifyContent: 'center', padding: 24 },
  title: { color: '#f8fafc', fontSize: 24, fontWeight: '700', marginBottom: 24 },
  input: { backgroundColor: '#1e293b', color: '#f8fafc', borderRadius: 8, padding: 14, marginBottom: 12 },
  error: { color: '#f87171', marginBottom: 12 },
  primary: { backgroundColor: '#3b82f6', borderRadius: 8, padding: 16, alignItems: 'center', marginBottom: 12 },
  primaryText: { color: '#f8fafc', fontSize: 16, fontWeight: '600' },
  link: { color: '#3b82f6', textAlign: 'center', padding: 8 },
});
