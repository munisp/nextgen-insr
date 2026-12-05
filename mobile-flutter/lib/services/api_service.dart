import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:dio/dio.dart';
import 'dart:convert';

const String _baseUrl = String.fromEnvironment('API_BASE_URL', defaultValue: 'https://api.insureportal.ng');

final _dio = Dio(BaseOptions(
  baseUrl: _baseUrl,
  connectTimeout: const Duration(seconds: 10),
  receiveTimeout: const Duration(seconds: 30),
  headers: {'Content-Type': 'application/json'},
));

// ── Providers ─────────────────────────────────────────────────────────────────

final dashboardKpiProvider = FutureProvider<Map<String, dynamic>>((ref) async {
  final response = await _dio.get('/api/trpc/insuranceKpiDashboard.getKpi');
  return (response.data as Map<String, dynamic>)['result']?['data'] ?? {};
});

final policiesProvider = FutureProvider<List<Map<String, dynamic>>>((ref) async {
  final response = await _dio.get('/api/trpc/policies.list');
  final data = (response.data as Map<String, dynamic>)['result']?['data'];
  return (data as List<dynamic>?)?.cast<Map<String, dynamic>>() ?? [];
});

final claimsProvider = FutureProvider<List<Map<String, dynamic>>>((ref) async {
  final response = await _dio.get('/api/trpc/claims.list');
  final data = (response.data as Map<String, dynamic>)['result']?['data'];
  return (data as List<dynamic>?)?.cast<Map<String, dynamic>>() ?? [];
});

final walletProvider = FutureProvider<Map<String, dynamic>>((ref) async {
  final response = await _dio.get('/api/trpc/agentFloatTransfer.getBalance');
  return (response.data as Map<String, dynamic>)['result']?['data'] ?? {};
});

final kycStatusProvider = FutureProvider<Map<String, dynamic>>((ref) async {
  final response = await _dio.get('/api/trpc/kycVerification.getStatus');
  return (response.data as Map<String, dynamic>)['result']?['data'] ?? {};
});

final agentDashboardProvider = FutureProvider<Map<String, dynamic>>((ref) async {
  final response = await _dio.get('/api/trpc/agentManagement.getDashboard');
  return (response.data as Map<String, dynamic>)['result']?['data'] ?? {};
});

// ── Media evidence (W52b) ─────────────────────────────────────────────────────
// Wired to the W50 mediaEvidence procs. PRECONDITION_FAILED surfaces verbatim
// when MEDIA_EVIDENCE_URL is not configured — honest degraded state.

final mediaEvidenceStatusProvider = FutureProvider<Map<String, dynamic>>((ref) async {
  final response = await _dio.get('/api/trpc/mediaEvidence.serviceStatus');
  return (response.data as Map<String, dynamic>)['result']?['data'] ?? {};
});

final mediaConsistencyProvider =
    FutureProvider.family<Map<String, dynamic>, int>((ref, claimId) async {
  final response = await _dio.get(
    '/api/trpc/mediaEvidence.consistencyCheck',
    queryParameters: {'input': jsonEncode({'claimId': claimId})},
  );
  return (response.data as Map<String, dynamic>)['result']?['data'] ?? {};
});

Future<Map<String, dynamic>> embedAndStoreMedia({
  required int claimId,
  required String kind,
  required String mediaB64,
}) async {
  final response = await _dio.post(
    '/api/trpc/mediaEvidence.embedAndStore',
    data: {'claimId': claimId, 'kind': kind, 'mediaB64': mediaB64},
  );
  return (response.data as Map<String, dynamic>)['result']?['data'] ?? {};
}
