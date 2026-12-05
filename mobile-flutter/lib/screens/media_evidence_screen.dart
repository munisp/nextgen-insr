/// media_evidence_screen.dart — 2026-12-05 (W52b): native mobile console for
/// the media-evidence embedding procs (W50) and the settlement duplicate gate
/// (W51). Mirrors the W52a admin web page:
///   1. service status (honest degraded state — PRECONDITION_FAILED shown
///      verbatim when MEDIA_EVIDENCE_URL is not configured);
///   2. embed & store (file_picker → base64 → embedAndStore);
///   3. cross-modal consistency by claim (consistencyCheck).
import 'dart:convert';

import 'package:file_picker/file_picker.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../services/api_service.dart';

class MediaEvidenceScreen extends ConsumerStatefulWidget {
  const MediaEvidenceScreen({super.key});

  @override
  ConsumerState<MediaEvidenceScreen> createState() => _MediaEvidenceScreenState();
}

class _MediaEvidenceScreenState extends ConsumerState<MediaEvidenceScreen> {
  final _claimController = TextEditingController();
  final _consistencyController = TextEditingController();
  String _kind = 'audio';
  String? _pickedName;
  String? _mediaB64;
  bool _embedding = false;
  String? _embedResult;
  String? _embedError;

  Future<void> _pickFile() async {
    final result = await FilePicker.platform.pickFiles(
      type: FileType.custom,
      allowedExtensions: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'mp4', 'mov', 'mkv', 'webm'],
      withData: true,
    );
    final file = result?.files.first;
    if (file == null || file.bytes == null) return;
    setState(() {
      _pickedName = file.name;
      _mediaB64 = base64Encode(file.bytes!);
    });
  }

  Future<void> _submitEmbed() async {
    final claimId = int.tryParse(_claimController.text.trim());
    if (claimId == null || claimId <= 0 || _mediaB64 == null) return;
    setState(() {
      _embedding = true;
      _embedResult = null;
      _embedError = null;
    });
    try {
      final resp = await embedAndStoreMedia(claimId: claimId, kind: _kind, mediaB64: _mediaB64!);
      setState(() => _embedResult = 'Stored embedding #${resp['id']} (dim ${resp['dim']})');
    } catch (e) {
      setState(() => _embedError = '$e');
    } finally {
      setState(() => _embedding = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final statusAsync = ref.watch(mediaEvidenceStatusProvider);

    return Scaffold(
      appBar: AppBar(
        title: const Text('Media Evidence'),
        backgroundColor: const Color(0xFF0F172A),
        foregroundColor: Colors.white,
      ),
      body: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          // 1. Service status
          Card(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text('Service status', style: TextStyle(fontWeight: FontWeight.bold)),
                  const SizedBox(height: 8),
                  statusAsync.when(
                    loading: () => const Text('Checking…'),
                    error: (e, _) => Text('Error: $e', style: const TextStyle(color: Colors.red)),
                    data: (data) => Text(
                      const JsonEncoder.withIndent('  ').convert(data),
                      style: const TextStyle(fontFamily: 'monospace', fontSize: 12),
                    ),
                  ),
                ],
              ),
            ),
          ),
          const SizedBox(height: 12),
          // 2. Embed & store
          Card(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text('Embed & store evidence', style: TextStyle(fontWeight: FontWeight.bold)),
                  const SizedBox(height: 8),
                  TextField(
                    controller: _claimController,
                    keyboardType: TextInputType.number,
                    decoration: const InputDecoration(labelText: 'Claim ID', border: OutlineInputBorder()),
                  ),
                  const SizedBox(height: 8),
                  Row(
                    children: [
                      DropdownButton<String>(
                        value: _kind,
                        items: const [
                          DropdownMenuItem(value: 'audio', child: Text('audio')),
                          DropdownMenuItem(value: 'video', child: Text('video')),
                        ],
                        onChanged: (v) => setState(() => _kind = v ?? 'audio'),
                      ),
                      const SizedBox(width: 12),
                      Expanded(
                        child: OutlinedButton.icon(
                          onPressed: _pickFile,
                          icon: const Icon(Icons.attach_file),
                          label: Text(_pickedName ?? 'Pick media file'),
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 8),
                  SizedBox(
                    width: double.infinity,
                    child: FilledButton(
                      onPressed: (_mediaB64 == null || _embedding) ? null : _submitEmbed,
                      child: Text(_embedding ? 'Embedding…' : 'Embed & store'),
                    ),
                  ),
                  if (_embedResult != null)
                    Text(_embedResult!, style: const TextStyle(color: Colors.green)),
                  if (_embedError != null)
                    Text(_embedError!, style: const TextStyle(color: Colors.red)),
                ],
              ),
            ),
          ),
          const SizedBox(height: 12),
          // 3. Cross-modal consistency
          Card(
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text('Cross-modal consistency (audio ↔ video)',
                      style: TextStyle(fontWeight: FontWeight.bold)),
                  const SizedBox(height: 8),
                  TextField(
                    controller: _consistencyController,
                    keyboardType: TextInputType.number,
                    decoration: const InputDecoration(labelText: 'Claim ID', border: OutlineInputBorder()),
                    onSubmitted: (_) => setState(() {}),
                  ),
                  const SizedBox(height: 8),
                  Builder(builder: (ctx) {
                    final id = int.tryParse(_consistencyController.text.trim());
                    if (id == null || id <= 0) {
                      return const Text('Enter a claim ID to score.', style: TextStyle(color: Colors.grey));
                    }
                    final consAsync = ref.watch(mediaConsistencyProvider(id));
                    return consAsync.when(
                      loading: () => const Text('Scoring…'),
                      error: (e, _) => Text('Error: $e', style: const TextStyle(color: Colors.red)),
                      data: (data) => Text(
                        'Claim ${data['claimId']} similarity: ${(data['similarity'] as num?)?.toStringAsFixed(4) ?? '—'}',
                        style: const TextStyle(fontWeight: FontWeight.bold),
                      ),
                    );
                  }),
                ],
              ),
            ),
          ),
        ],
      ),
    );
  }
}
