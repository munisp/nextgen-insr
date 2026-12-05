/**
 * w51MediaEvidenceGate.test.ts — 2026-12-05 (W51): settlement fraud-gate
 * media-evidence duplicate screen contract tests.
 *
 * NO mocks/fakes/stubs — these tests pin PURE semantics only:
 *   - the block-threshold constant default + env override (real exported
 *     value from the real module);
 *   - the fail-closed service-URL loader (real throw without config).
 * DB/service-dependent paths are exercised by the CI vitest suites against
 * real infra; nothing here fabricates a screen.
 */
import { describe, expect, it, vi, afterEach } from "vitest";

afterEach(() => {
  vi.resetModules();
});

describe("W51: media-evidence duplicate screen constants", () => {
  it("defaults the block similarity to 0.98 when the env override is absent", async () => {
    delete process.env.MEDIA_DUP_BLOCK_SIMILARITY;
    const mod = await import("../claimFraudGate");
    expect(mod.MEDIA_DUP_BLOCK_SIMILARITY).toBe(0.98);
  });

  it("honours the MEDIA_DUP_BLOCK_SIMILARITY env override", async () => {
    process.env.MEDIA_DUP_BLOCK_SIMILARITY = "0.9";
    const mod = await import("../claimFraudGate");
    expect(mod.MEDIA_DUP_BLOCK_SIMILARITY).toBe(0.9);
    delete process.env.MEDIA_DUP_BLOCK_SIMILARITY;
  });
});

describe("W51: fail-closed service URL loader (pure)", () => {
  it("throws MediaEvidenceNotConfiguredError without MEDIA_EVIDENCE_URL", async () => {
    const { loadMediaEvidenceUrl, MediaEvidenceNotConfiguredError } = await import(
      "../mediaEvidenceClient"
    );
    expect(() => loadMediaEvidenceUrl({})).toThrow(MediaEvidenceNotConfiguredError);
  });

  it("returns the trimmed base URL when configured", async () => {
    const { loadMediaEvidenceUrl } = await import("../mediaEvidenceClient");
    expect(loadMediaEvidenceUrl({ MEDIA_EVIDENCE_URL: "http://svc:8093/" })).toBe(
      "http://svc:8093"
    );
  });
});
