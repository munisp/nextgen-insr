/**
 * mediaEvidence.ts — 2026-12-05 (W50): embedding evidence router.
 * Wires the media-evidence-mjepa service (fail-closed) to stored evidence
 * embeddings for duplicate-evidence detection and cross-modal consistency.
 *
 * Fail-closed contract (never fabricates an embedding or score):
 *   - MEDIA_EVIDENCE_URL unset → PRECONDITION_FAILED on every proc;
 *   - service unavailable/error → BAD_REQUEST with provider status;
 *   - embedAndStore stores ONLY embeddings returned by the real service;
 *   - consistencyCheck fails NOT_FOUND when the claim lacks either modality
 *     (never averages or invents one).
 */
import { TRPCError } from "@trpc/server";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";

import { auditLog } from "../../drizzle/schema";
import { mediaEvidenceEmbeddings } from "../../drizzle/schema.w10a";
import {
  getMediaEvidenceHealth,
  loadMediaEvidenceUrl,
  MediaEvidenceError,
  MediaEvidenceNotConfiguredError,
  postMediaEvidence,
} from "../lib/mediaEvidenceClient";
import { adminProcedure, router } from "../_core/trpc";
import { getDb } from "../db";

async function requireServiceUrl(): Promise<string> {
  try {
    return loadMediaEvidenceUrl(process.env);
  } catch (err) {
    if (err instanceof MediaEvidenceNotConfiguredError) {
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: err.message });
    }
    throw err;
  }
}

function mapServiceError(err: unknown): TRPCError {
  if (err instanceof MediaEvidenceError) {
    return new TRPCError({ code: "BAD_REQUEST", message: err.message });
  }
  throw err;
}

async function requireDb() {
  const db = await getDb();
  if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
  return db;
}

export const mediaEvidenceRouter = router({
  /** Service health pass-through (honest degraded state, no fabrication). */
  serviceStatus: adminProcedure.query(async () => {
    const baseUrl = await requireServiceUrl();
    try {
      return await getMediaEvidenceHealth(baseUrl);
    } catch (err) {
      throw mapServiceError(err);
    }
  }),

  /**
   * Embed audio/video evidence via the real service and store the embedding
   * against the claim. Nothing is stored when the service fails.
   */
  embedAndStore: adminProcedure
    .input(
      z.object({
        claimId: z.number().int().positive(),
        kind: z.enum(["audio", "video"]),
        mediaB64: z.string().min(1).max(50_000_000),
      })
    )
    .mutation(async ({ input }) => {
      const baseUrl = await requireServiceUrl();
      const body = input.kind === "audio" ? { audio_b64: input.mediaB64 } : { video_b64: input.mediaB64 };
      let resp: { embedding: number[]; dim: number };
      try {
        resp = await postMediaEvidence<{ embedding: number[]; dim: number }>(
          baseUrl,
          `/embed/${input.kind}`,
          body
        );
      } catch (err) {
        throw mapServiceError(err);
      }
      const db = await requireDb();
      const [row] = await db
        .insert(mediaEvidenceEmbeddings)
        .values({ claimId: input.claimId, kind: input.kind, embedding: resp.embedding, dim: resp.dim })
        .returning({ id: mediaEvidenceEmbeddings.id });
      await db.insert(auditLog).values({
        action: "media_evidence_embedded",
        resource: "media_evidence_embeddings",
        resourceId: String(row.id),
        status: "success",
        metadata: { claimId: input.claimId, kind: input.kind, dim: resp.dim },
      } as never);
      return { id: row.id, dim: resp.dim };
    }),

  /**
   * Duplicate-evidence detection: score a query embedding against stored
   * embeddings (limit 500 most recent) via the service's cosine scorer.
   * Hits ≥ minSimilarity are audit-logged (real signal for fraud review).
   */
  duplicateCheck: adminProcedure
    .input(
      z.object({
        embedding: z.array(z.number()).min(1),
        topK: z.number().int().min(1).max(50).default(5),
        minSimilarity: z.number().min(0).max(1).default(0.98),
      })
    )
    .mutation(async ({ input }) => {
      const baseUrl = await requireServiceUrl();
      const db = await requireDb();
      const rows = await db
        .select({
          id: mediaEvidenceEmbeddings.id,
          claimId: mediaEvidenceEmbeddings.claimId,
          kind: mediaEvidenceEmbeddings.kind,
          embedding: mediaEvidenceEmbeddings.embedding,
        })
        .from(mediaEvidenceEmbeddings)
        .orderBy(desc(mediaEvidenceEmbeddings.id))
        .limit(500);
      if (rows.length === 0) {
        return { hits: [] as Array<{ id: number; claimId: number; kind: string; similarity: number }> };
      }
      let scored: { hits: Array<{ index: number; similarity: number }> };
      try {
        scored = await postMediaEvidence<{ hits: Array<{ index: number; similarity: number }> }>(
          baseUrl,
          "/score/duplicate",
          { query: input.embedding, candidates: rows.map((r) => r.embedding as number[]), top_k: input.topK }
        );
      } catch (err) {
        throw mapServiceError(err);
      }
      const hits = scored.hits.map((h) => ({
        id: rows[h.index].id,
        claimId: rows[h.index].claimId,
        kind: rows[h.index].kind,
        similarity: h.similarity,
      }));
      const flagged = hits.filter((h) => h.similarity >= input.minSimilarity);
      if (flagged.length > 0) {
        await db.insert(auditLog).values({
          action: "media_evidence_duplicate_flagged",
          resource: "media_evidence_embeddings",
          resourceId: String(flagged[0].id),
          status: "success",
          metadata: { flaggedCount: flagged.length, minSimilarity: input.minSimilarity },
        } as never);
      }
      return { hits };
    }),

  /**
   * Cross-modal consistency for a claim: cosine similarity between the
   * claim's latest audio embedding and latest video embedding. Fails
   * NOT_FOUND when either modality is absent — never invents a score.
   */
  consistencyCheck: adminProcedure
    .input(z.object({ claimId: z.number().int().positive() }))
    .query(async ({ input }) => {
      const baseUrl = await requireServiceUrl();
      const db = await requireDb();
      const latestByKind = async (kind: "audio" | "video") => {
        const [row] = await db
          .select({ embedding: mediaEvidenceEmbeddings.embedding })
          .from(mediaEvidenceEmbeddings)
          .where(and(eq(mediaEvidenceEmbeddings.claimId, input.claimId), eq(mediaEvidenceEmbeddings.kind, kind)))
          .orderBy(desc(mediaEvidenceEmbeddings.id))
          .limit(1);
        return row?.embedding as number[] | undefined;
      };
      const [audioEmb, videoEmb] = await Promise.all([latestByKind("audio"), latestByKind("video")]);
      if (!audioEmb || !videoEmb) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `claim ${input.claimId} lacks ${!audioEmb ? "audio" : "video"} evidence embedding`,
        });
      }
      let resp: { similarity: number };
      try {
        resp = await postMediaEvidence<{ similarity: number }>(baseUrl, "/score/consistency", {
          audio: audioEmb,
          video: videoEmb,
        });
      } catch (err) {
        throw mapServiceError(err);
      }
      return { claimId: input.claimId, similarity: resp.similarity };
    }),
});
