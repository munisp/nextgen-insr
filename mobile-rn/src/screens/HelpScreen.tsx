/**
 * HelpScreen.tsx — 2026-12-06 (W54 tranche 2): static honest FAQ + entry to
 * the real support ticket flow (SupportScreen). No fake contact channels —
 * only routes that exist are offered.
 */
import React from 'react';
import { View, Text, TouchableOpacity, ScrollView, StyleSheet } from 'react-native';
import { useNavigation } from '@react-navigation/native';

const FAQ = [
  { q: 'How do I send money?', a: 'Use Send Money from the dashboard. You will see the rate and fees before you confirm.' },
  { q: 'How long does a transfer take?', a: 'Delivery time is shown on the tracking screen for each transfer. Open History and tap the transfer to track it.' },
  { q: 'How do I lock an exchange rate?', a: 'Open Lock Rate, choose the currencies and amount, and confirm. The locked rate applies to transfers made within the lock window shown.' },
  { q: 'Why is my account limited?', a: 'Limits depend on your KYC tier. Complete document verification to raise your tier.' },
  { q: 'How do I secure my account?', a: 'Set a PIN and enable biometrics under Settings → Security.' },
];

export default function HelpScreen() {
  const navigation = useNavigation<any>();
  return (
    <ScrollView style={styles.container} contentContainerStyle={{ padding: 16 }}>
      <Text style={styles.section}>Frequently asked questions</Text>
      {FAQ.map((f, i) => (
        <View key={i} style={styles.card}>
          <Text style={styles.q}>{f.q}</Text>
          <Text style={styles.a}>{f.a}</Text>
        </View>
      ))}
      <TouchableOpacity style={styles.primary} onPress={() => navigation.navigate('Support')}>
        <Text style={styles.primaryText}>Contact support</Text>
      </TouchableOpacity>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a' },
  section: { color: '#94a3b8', fontSize: 14, fontWeight: '600', marginBottom: 12 },
  card: { backgroundColor: '#1e293b', borderRadius: 8, padding: 16, marginBottom: 8 },
  q: { color: '#f8fafc', fontWeight: '600', marginBottom: 6 },
  a: { color: '#94a3b8', fontSize: 13, lineHeight: 20 },
  primary: { backgroundColor: '#3b82f6', borderRadius: 8, padding: 16, alignItems: 'center', marginTop: 16 },
  primaryText: { color: '#f8fafc', fontSize: 16, fontWeight: '600' },
});
