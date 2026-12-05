/**
 * BeneficiariesScreen.tsx — 2026-12-06 (W55 tranche 3): hub routing to the
 * real beneficiary list and add flows (both existing endpoints).
 */
import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { useNavigation } from '@react-navigation/native';

export default function BeneficiariesScreen() {
  const navigation = useNavigation<any>();
  return (
    <View style={styles.container}>
      <TouchableOpacity style={styles.card} onPress={() => navigation.navigate('BeneficiaryList')}>
        <Text style={styles.title}>My beneficiaries</Text>
        <Text style={styles.body}>View and manage saved recipients.</Text>
      </TouchableOpacity>
      <TouchableOpacity style={styles.card} onPress={() => navigation.navigate('AddBeneficiary')}>
        <Text style={styles.title}>Add beneficiary</Text>
        <Text style={styles.body}>Save a new recipient for faster transfers.</Text>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0f172a', padding: 16 },
  card: { backgroundColor: '#1e293b', borderRadius: 12, padding: 20, marginBottom: 12 },
  title: { color: '#f8fafc', fontSize: 16, fontWeight: '600', marginBottom: 6 },
  body: { color: '#94a3b8', fontSize: 13 },
});
