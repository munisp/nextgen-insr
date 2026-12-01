-- tests/integration/fixtures/w10b-seed.sql — 2026-12-01 (W10-B fix1 F1)
-- Test-only fixture: deterministic active laboratory for integration tests.
-- Loaded by the test harness ONLY — never part of a production migration.
-- This seed bypasses the normal vetting state machine (acceptable in tests
-- because the test itself exercises the vetting path on OTHER partners).
INSERT INTO partner_organizations (
  tenant_id, type, legal_name, rc_number, license_number, license_authority,
  address, state, lga, contact, status, created_by
)
VALUES (
  NULL, 'laboratory', 'W10B Test Lab', 'RC-TEST-001', 'MLSCN-LAB-TEST-001',
  'MLSCN', '1 Test Avenue', 'Lagos', 'Ikeja',
  '{"phone":"+2348000000001","email":"lab@test.w10b"}', 'active', 0
)
ON CONFLICT DO NOTHING;

-- Also seed a capability row so activation fail-closed is satisfied.
INSERT INTO partner_service_capabilities (partner_id, service_code, service_name, active)
SELECT id, 'medical_exam', 'Medical Examination', true
FROM partner_organizations
WHERE legal_name = 'W10B Test Lab'
ON CONFLICT DO NOTHING;
