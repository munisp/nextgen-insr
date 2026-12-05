/**
 * OnboardingScreen.tsx — 2026-12-06 (W53): first-run carousel.
 * Static honest product copy only — no fabricated rates or promises.
 */
import React, { useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { useNavigation } from '@react-navigation/native';

const SLIDES = [
  { title: 'Send money home', body: 'Remittance to Nigeria with tracked delivery and real-time status.' },
  { title: 'Lock your rate', body: 'See the exchange rate before you send and lock it for your transfer.' },
  { title: 'Your agent network', body: 'Cash in and cash out through registered agents near your recipient.' },
];

export default function OnboardingScreen() {
  const navigation = useNavigation<any>();
  const [index, setIndex] = useState(0);
  const slide = SLIDES[index];

  return (
    <View style={styles.container}>
      <View style={styles.card}>
        <Text style={styles.title}>{slide.title}</Text>
        <Text style={styles.body}>{slide.body}</Text>
        <View style={styles.dots}>
          {SLIDES.map((_, i) => (
            <View key={i} style={[styles.dot, i === index && styles.dotActive]} />
          ))}
        </View>
      </View>
      {index < SLIDES.length - 1 ? (
        <TouchableOpacity style={styles.primary} onPress={() => setIndex(index + 1)}>
          <Text style={styles.primaryText}>Next</Text>
        </TouchableOpacity>
      ) : (
        <>
          <TouchableOpacity style={styles.primary} onPress={() => navigation.navigate('Register')}>
            <Text style={styles.primaryText}>Create account</Text>
          </TouchableOpacity>
          <TouchableOpacity style={styles.secondary} onPress={() => navigation.navigate('Login')}>
            <Text style={styles.secondaryText}>I already have an account</Text>
          </TouchableOpacity>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a', justifyContent: 'center', padding: 24 },
  card: { marginBottom: 48 },
  title: { color: '#f8fafc', fontSize: 28, fontWeight: '700', marginBottom: 12 },
  body: { color: '#94a3b8', fontSize: 16, lineHeight: 24 },
  dots: { flexDirection: 'row', marginTop: 24 },
  dot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#334155', marginRight: 8 },
  dotActive: { backgroundColor: '#3b82f6' },
  primary: { backgroundColor: '#3b82f6', borderRadius: 8, padding: 16, alignItems: 'center', marginBottom: 12 },
  primaryText: { color: '#f8fafc', fontSize: 16, fontWeight: '600' },
  secondary: { padding: 16, alignItems: 'center' },
  secondaryText: { color: '#3b82f6', fontSize: 16 },
});
