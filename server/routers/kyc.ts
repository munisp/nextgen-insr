/**
 * KYC Router — tRPC procedures bridging Insurance Portal to the open-source KYC/KYB engines
 *
 * Procedures:
 *  kyc.startLiveness       — create a liveness challenge (returns challengeId + instruction)
 *  kyc.submitLivenessFrame — submit a base64 frame to verify the challenge
 *  kyc.verifyDocument      — submit a base64 document image for OCR extraction
 *  kyc.getStatus           — get the current KYC session status for the logged-in agent
 *  kyc.listSessions        — admin: list all KYC sessions with pagination
 */

// =============================================================================
// NAVIGATION GUIDE — KYC Router (834 lines, 17 procedures)
// =============================================================================
// KYC/KYB engine bridge for POS Shell: liveness checks, document verification,
// device fingerprinting, geo-risk correlations, and admin oversight.
//
// ── Cooldown Management ──────────────────────────────────────────────────────
//  64. checkCooldown          — Check KYC cooldown for agent
//  79. adminClearCooldown     — Clear cooldown (admin)
//  96. adminGetCooldowns      — List all cooldowns (admin)
//
// ── Device Fingerprinting ────────────────────────────────────────────────────
// 165. registerDevice         — Register device fingerprint
// 204. recordDeviceAttempt    — Record authentication attempt
// 246. adminDeviceHistories   — Device history (admin)
// 251. adminProblematicDevices — Flagged devices (admin)
//
// ── Liveness Verification ────────────────────────────────────────────────────
// 280. startLiveness          — Create liveness challenge
// 361. submitLivenessFrame    — Submit frame for verification
//
// ── Document Verification ────────────────────────────────────────────────────
// 454. verifyDocument         — OCR document extraction
// 572. getStatus             — KYC session status for agent
// 623. listSessions          — All KYC sessions (admin)
//
// ── Additional Procedures ────────────────────────────────────────────────────
// 690. requestDocumentUpload  — Request document upload
// 754. geoIpCorrelate         — Geo-IP risk check
// 813. adminGeoCorrelations   — Geo correlation data (admin)
// 818. adminHighRiskGeo      — High-risk geos list (admin)
// 825. adminClearGeoData     — Clear geo data (admin)
// ─────────────────────────────────────────────────────────────────────────────
import { TRPCError } from "@trpc/server";
import { eq, desc } from "drizzle-orm";
import { z } from "zod";

import { kycSessions } from "../../drizzle/schema.js";
import {
  createLivenessChallenge,
  // 2026-12-01 (W7-B apply): verifyLivenessChallenge import removed — the
  // single-frame legacy path was replaced by the multi-frame engine flow.
  processDocument,
  storeComplianceRecord,
  // 2026-12-01 (W7-B apply): engine multi-frame challenge adapters
  startEngineLivenessChallenge,
  submitEngineChallengeFrame,
  completeEngineLivenessChallenge,
  enginePassiveLiveness,
  engineFaceEmotion,
} from "../_core/kycClient.js";
import { logger } from '../_core/logger';
import { router, protectedProcedure, adminProcedure } from "../_core/trpc.js";
import { getDb } from "../db.js";
import { getAgentFromCookie } from "../middleware/agentAuth.js";
import {
  isLockedOut,
  recordLivenessFailure,
  recordLivenessSuccess,
  clearCooldown,
  getCooldownStatus,
  analyzePassiveLiveness,
  createDeviceFingerprint,
  getDeviceThresholds,
  recordDeviceLivenessAttempt,
  getDeviceLivenessHistory,
  getAllDeviceHistories,
  getProblematicDevices,
  resolveGeoIp,
  correlateGeoIp,
  getAllGeoCorrelations,
  getHighRiskCorrelations,
  clearGeoIpData,
} from "../middleware/livenessSecurityEnhancements.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

async function requireAgent(req: Request | any) {
  const agent = await getAgentFromCookie(req);
  if (!agent)
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "Agent session required",
    });
  return agent;
}

// ─── Router ───────────────────────────────────────────────────────────────────

export const kycRouter = router({
  // ─── Retry Cooldown ──────────────────────────────────────────────────────────

  /** Check if the current user is locked out from liveness checks */
  checkCooldown: protectedProcedure.query(async ({ ctx }) => {
    try {
      const agent = await requireAgent(ctx.req);
      return await isLockedOut(`agent-${agent.id}`);
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message:
          error instanceof Error ? error.message : "Internal server error",
      });
    }
  }),

  /** Admin: clear cooldown for a specific user */
  adminClearCooldown: adminProcedure
    .input(z.object({ userId: z.string() }))
    .mutation(async ({ input }) => {
      try {
        const cleared = await clearCooldown(input.userId);
        return { cleared, userId: input.userId };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),

  /** Admin: get all active cooldowns */
  adminGetCooldowns: adminProcedure.query(async () => {
    return { cooldowns: await getCooldownStatus() };
  }),

  // ─── Server-side Passive Liveness ────────────────────────────────────────────

  /** Submit a single frame for server-side passive liveness analysis (no motion needed) */
  passiveLiveness: protectedProcedure
    .input(
      z.object({
        frameBase64: z.string().min(100),
        sessionId: z.number().int().positive().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      try {
        const agent = await requireAgent(ctx.req);
        const userId = `agent-${agent.id}`;

        // Check cooldown
        const cooldown = await isLockedOut(userId);
        if (cooldown.locked) {
          throw new TRPCError({
            code: "TOO_MANY_REQUESTS",
            message: `Too many failed attempts. Please wait ${Math.ceil(cooldown.remainingMs / 60000)} minutes before trying again.`,
          });
        }

        // Run passive analysis
        const result = analyzePassiveLiveness(input.frameBase64);

        // Record success/failure
        if (result.isLive) {
          await recordLivenessSuccess(userId);
        } else {
          await recordLivenessFailure(userId);
        }

        // Update KYC session if provided
        if (input.sessionId) {
          const db = (await getDb())!;
          if (db) {
            await db
              .update(kycSessions)
              .set({
                status: result.isLive ? "liveness_passed" : "liveness_failed",
                livenessPassed: result.isLive,
                livenessScore: result.confidence.toString(),
                livenessMethod: "passive_texture_frequency",
                updatedAt: new Date(),
              })
              .where(eq(kycSessions.id, input.sessionId));
          }
        }

        return result;
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),

  // ─── Device Fingerprinting ───────────────────────────────────────────────────

  /** Register device fingerprint and get adaptive thresholds */
  registerDevice: protectedProcedure
    .input(
      z.object({
        userAgent: z.string(),
        cameraWidth: z.number().int().positive(),
        cameraHeight: z.number().int().positive(),
        screenWidth: z.number().int().positive(),
        screenHeight: z.number().int().positive(),
        pixelRatio: z.number().positive(),
      })
    )
    .mutation(async ({ input }) => {
      try {
        const fingerprint = createDeviceFingerprint(input);
        const thresholds = getDeviceThresholds(fingerprint);
        const history = await getDeviceLivenessHistory(fingerprint.fingerprintHash);

        return {
          fingerprint,
          thresholds,
          history: history
            ? {
                successRate: history.successRate,
                totalAttempts: history.attempts.length,
                avgScore: history.avgScore,
              }
            : null,
        };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),

  /** Record a liveness attempt result for device analytics */
  recordDeviceAttempt: protectedProcedure
    .input(
      z.object({
        userAgent: z.string(),
        cameraWidth: z.number().int().positive(),
        cameraHeight: z.number().int().positive(),
        screenWidth: z.number().int().positive(),
        screenHeight: z.number().int().positive(),
        pixelRatio: z.number().positive(),
        passed: z.boolean(),
        method: z.string(),
        score: z.number().min(0).max(1),
      })
    )
    .mutation(async ({ input }) => {
      try {
        const fingerprint = createDeviceFingerprint({
          userAgent: input.userAgent,
          cameraWidth: input.cameraWidth,
          cameraHeight: input.cameraHeight,
          screenWidth: input.screenWidth,
          screenHeight: input.screenHeight,
          pixelRatio: input.pixelRatio,
        });
        await recordDeviceLivenessAttempt(
          fingerprint,
          input.passed,
          input.method,
          input.score
        );
        return { recorded: true, fingerprintHash: fingerprint.fingerprintHash };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),

  /** Admin: get all device histories for analytics dashboard */
  adminDeviceHistories: adminProcedure.query(async () => {
    return { devices: await getAllDeviceHistories() };
  }),

  /** Admin: get problematic devices that consistently fail */
  adminProblematicDevices: adminProcedure
    .input(
      z.object({
        minAttempts: z.number().int().min(1).default(5),
        maxSuccessRate: z.number().min(0).max(1).default(0.5),
      })
    )
    .query(async ({ input }) => {
      try {
        return {
          devices: await getProblematicDevices(
            input.minAttempts,
            input.maxSuccessRate
          ),
        };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),

  /**
   * Create a new KYC session and return a liveness challenge.
   * The Insurance Portal camera will display the challenge instruction to the agent.
   */
  startLiveness: protectedProcedure
    .input(
      z.object({
        method: z
          .enum([
            "active_blink",
            "active_smile",
            "active_head_movement",
            "passive",
          ])
          .default("active_blink"),
      })
    )
    .mutation(async ({ input, ctx }) => {
      try {
        const agent = await requireAgent(ctx.req);
        const userId = `agent-${agent.id}`;

        // Check cooldown before starting
        const cooldown = await isLockedOut(userId);
        if (cooldown.locked) {
          throw new TRPCError({
            code: "TOO_MANY_REQUESTS",
            message: `Too many failed attempts. Please wait ${Math.ceil(cooldown.remainingMs / 60000)} minutes before trying again.`,
          });
        }

        const db = (await getDb())!;
        if (!db)
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "DB unavailable",
          });

        // 2026-12-01 (W7-B apply): server-issued challenge — RANDOM type from
        // the PROVEN set ["head_turn","smile"] ("blink" excluded: the engine
        // has no per-frame EAR evidence source — see W7-B report §4 and
        // kyc-kyb-system/deepface-liveness-engine
        // tests/test_challenge_evaluation.py), an unguessable id, and a
        // single-use engine session (10-min TTL, Redis-backed; replay
        // impossible after complete).
        // HONEST FALLBACK NOTE: when the engine is unreachable we still
        // create a legacy challenge so session creation UX is unchanged —
        // but a legacy row can NEVER pass the multi-frame path in
        // submitLivenessFrame (no engine session exists for its challengeId,
        // so frame POSTs 404 → fail-closed). The user must start a NEW
        // challenge once the engine is healthy; nothing passes on the
        // fallback path.
        const engineTypes = ["head_turn", "smile"] as const;
        const challengeType =
          engineTypes[
            crypto.getRandomValues(new Uint8Array(1))[0] % engineTypes.length
          ];
        const engineChallengeId = crypto.randomUUID();
        const engineStart = await startEngineLivenessChallenge(
          engineChallengeId,
          challengeType
        );
        const challenge = engineStart
          ? {
              challengeId: engineChallengeId,
              method: challengeType,
              instruction: engineStart.instructions,
              expiresAt: Date.now() + 600_000, // engine session TTL: 10 min
            }
          : await createLivenessChallenge(input.method);

        // Insert a new KYC session row
        const [session] = await db
          .insert(kycSessions)
          .values({
            agentId: agent.id,
            status: "pending",
            // 2026-12-01 (W7-B apply, verifier B3): store the SERVER-issued
            // challenge type — NEVER the client-supplied input.method (whose
            // enum is active_* and never equals "smile"/"head_turn").
            // submitLivenessFrame derives its evidence strategy from this
            // stored value.
            livenessMethod: challenge?.method ?? input.method,
            livenessChallenge: challenge?.challengeId ?? null,
          })
          .returning();

        if (!challenge) {
          // Service unavailable — return session ID so the client can still proceed
          return {
            sessionId: session.id,
            challengeId: null,
            instruction:
              "Liveness service unavailable — please retake your selfie",
            method: input.method,
            serviceAvailable: false,
          };
        }

        return {
          sessionId: session.id,
          challengeId: challenge.challengeId,
          instruction: challenge.instruction,
          method: challenge.method,
          serviceAvailable: true,
        };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),

  /**
   * Submit a base64-encoded video frame to verify the liveness challenge.
   * Updates the KYC session with the liveness result.
   */
  submitLivenessFrame: protectedProcedure
    .input(
      z.object({
        sessionId: z.number().int().positive(),
        challengeId: z.string(),
        // 2026-12-01 (W7-B apply): multi-frame evidence (was ONE replayable
        // frameBase64). 3-30 frames per challenge.
        framesBase64: z.array(z.string().min(100)).min(3).max(30),
      })
    )
    .mutation(async ({ input, ctx }) => {
      try {
        const agent = await requireAgent(ctx.req);
        const db = (await getDb())!;
        if (!db)
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "DB unavailable",
          });

        // Fetch the session and verify ownership
        const [session] = await db
          .select()
          .from(kycSessions)
          .where(eq(kycSessions.id, input.sessionId))
          .limit(1);

        if (!session || session.agentId !== agent.id) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "KYC session not found",
          });
        }

        // 2026-12-01 (W7-B apply): bind the submitted challenge to the one
        // the SERVER issued for this session — a foreign/replayed
        // challengeId can never verify.
        if (
          !session.livenessChallenge ||
          session.livenessChallenge !== input.challengeId
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Challenge mismatch or expired",
          });
        }

        // Check cooldown
        const userId = `agent-${agent.id}`;
        const cooldown = await isLockedOut(userId);
        if (cooldown.locked) {
          throw new TRPCError({
            code: "TOO_MANY_REQUESTS",
            message: `Too many failed attempts. Please wait ${Math.ceil(cooldown.remainingMs / 60000)} minutes before trying again.`,
          });
        }

        // 2026-12-01 (W7-B apply): multi-frame engine path. Evidence per
        // frame is REAL end-to-end:
        //   - passive anti-spoof + face bbox from /liveness/detect
        //     (details.facial_area on the engine);
        //   - yaw proxy = bbox center-x in px across frames (the engine's
        //     head_turn evaluator requires a >10 range — any real head turn
        //     moves the bbox center by tens of px; static/jittery sequences
        //     fail, proven by the engine's test_challenge_evaluation.py);
        //   - dominant_emotion per frame from /face/analyze (smile only).
        // Any engine failure (null) keeps the fail-closed `liveness_failed`
        // mapping below.
        let result: {
          passed: boolean;
          score?: number;
          spoofingDetected?: boolean;
          raw?: unknown;
        } | null = null;
        // Derived from the SERVER-issued type stored on the session row by
        // startLiveness — never from client input. Rows created before this
        // patch (or via the legacy fallback) hold the legacy enum (active_*),
        // which maps to "head_turn" evidence here; their challengeIds have
        // no engine session, so frame POSTs 404 and they fail closed
        // regardless.
        const challengeType =
          session.livenessMethod === "smile" ? "smile" : "head_turn";
        let allFramesClean = true;
        let spoofScoreSum = 0;
        for (const frame of input.framesBase64) {
          const passive = await enginePassiveLiveness(
            frame,
            input.challengeId
          );
          if (!passive || !passive.isReal || !passive.facialArea) {
            allFramesClean = false;
            break;
          }
          spoofScoreSum += passive.antiSpoofScore;
          const yaw = passive.facialArea.x + passive.facialArea.w / 2;
          let emotion: string | undefined;
          if (challengeType === "smile") {
            const e = await engineFaceEmotion(frame, input.challengeId);
            if (!e) {
              allFramesClean = false;
              break;
            }
            emotion = e;
          }
          const ok = await submitEngineChallengeFrame(input.challengeId, {
            yaw,
            dominant_emotion: emotion,
          });
          if (!ok) {
            allFramesClean = false;
            break;
          }
        }
        if (allFramesClean) {
          const done = await completeEngineLivenessChallenge(
            input.challengeId
          );
          // 2026-12-01 (W7-C, T-W7B-OBS1): the engine echoes the SERVER-side
          // challenge_type it actually evaluated; it MUST equal the type
          // derived from the stored livenessMethod above. A mismatch (or a
          // missing echo from a stale engine) means the completed challenge
          // is not the one this session was issued — fail closed.
          const echoMatchesStored =
            done != null && done.challengeType === challengeType;
          if (done != null && !echoMatchesStored) {
            logger.warn(
              `[KYC] OBS-1 challenge_type mismatch — engine evaluated "${done.challengeType ?? "<no echo>"}", session stored "${challengeType}" (session ${session.id}); failing closed`
            );
          }
          result = done
            ? {
                passed: echoMatchesStored && done.passed,
                score: spoofScoreSum / input.framesBase64.length,
                spoofingDetected: false,
                raw: echoMatchesStored
                  ? done.raw
                  : {
                      echoMismatch: true,
                      engineChallengeType: done.challengeType ?? null,
                      storedChallengeType: challengeType,
                    },
              }
            : null;
        }
        // legacy single-frame path removed — framesBase64 is required now.

        const newStatus = result
          ? result.passed
            ? "liveness_passed"
            : "liveness_failed"
          : "liveness_failed";

        // Record success/failure for cooldown tracking
        if (result?.passed) {
          await recordLivenessSuccess(userId);
        } else {
          await recordLivenessFailure(userId);
        }

        await db
          .update(kycSessions)
          .set({
            status: newStatus,
            livenessPassed: result?.passed ?? false,
            livenessScore: result?.score?.toString() ?? null,
            livenessRaw: result?.raw ?? null,
            updatedAt: new Date(),
          })
          .where(eq(kycSessions.id, input.sessionId));

        return {
          sessionId: input.sessionId,
          passed: result?.passed ?? false,
          score: result?.score ?? 0,
          spoofingDetected: result?.spoofingDetected ?? false,
          status: newStatus,
        };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),

  /**
   * Submit a base64-encoded document image for OCR extraction.
   * Stores extracted fields in the KYC session and (optionally) in the compliance-kyc service.
   */
  verifyDocument: protectedProcedure
    .input(
      z.object({
        sessionId: z.number().int().positive(),
        imageBase64: z.string().min(100),
        docType: z.enum([
          "NIN",
          "BVN_CARD",
          "PASSPORT",
          "DRIVERS_LICENCE",
          "VOTER_CARD",
        ]),
      })
    )
    .mutation(async ({ input, ctx }) => {
      try {
        const agent = await requireAgent(ctx.req);
        const db = (await getDb())!;
        if (!db)
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "DB unavailable",
          });

        // Fetch and verify session ownership
        const [session] = await db
          .select()
          .from(kycSessions)
          .where(eq(kycSessions.id, input.sessionId))
          .limit(1);

        if (!session || session.agentId !== agent.id) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "KYC session not found",
          });
        }

        // Run OCR
        const ocr = await processDocument(input.imageBase64, input.docType);

        const hasFraud = (ocr?.fraudIndicators?.length ?? 0) > 0;
        const docPassed = !!ocr && ocr.confidence >= 0.6 && !hasFraud;
        const newStatus = docPassed ? "document_passed" : "document_failed";

        // Store in compliance-kyc service if OCR succeeded
        let complianceId: string | null = null;
        if (ocr && docPassed) {
          const record = await storeComplianceRecord({
            customerId: `agent-${agent.id}`,
            fullName: ocr.extractedName,
            idType: input.docType,
            idNumber: ocr.extractedIdNumber,
            livenessScore: session.livenessScore
              ? Number(session.livenessScore)
              : undefined,
            documentConfidence: ocr.confidence,
          });
          complianceId = record?.id ?? null;
        }

        // Determine final session status
        // 2026-12-01 (W7-A): canonical status machine — the terminal success
        // status is "verified" (was "completed"; see server/lib/kycSessionStatus.ts
        // and migration drizzle/0105_w7a_kyb.sql).
        const finalStatus =
          docPassed && session.livenessPassed ? "verified" : newStatus;

        await db
          .update(kycSessions)
          .set({
            status: finalStatus,
            docType: input.docType,
            docExtractedName: ocr?.extractedName ?? null,
            docExtractedDob: ocr?.extractedDob ?? null,
            docExtractedIdNumber: ocr?.extractedIdNumber ?? null,
            docConfidence: ocr?.confidence?.toString() ?? null,
            docFraudIndicators: ocr?.fraudIndicators ?? [],
            ocrRaw: ocr?.raw ?? null,
            complianceRecordId: complianceId,
            updatedAt: new Date(),
          })
          .where(eq(kycSessions.id, input.sessionId));

        // ── Fluvio KYC event (fire-and-forget) ─────────────────────────────────
        import("../lib/fluvioClient.js")
          .then(({ publishKycEvent }) =>
            publishKycEvent({
              sessionId: input.sessionId,
              status: finalStatus,
            })
          )
          .catch((e: unknown) =>
            logger.error("[Fluvio] KYC event failed:: " + e)
          );

        return {
          sessionId: input.sessionId,
          passed: docPassed,
          confidence: ocr?.confidence ?? 0,
          extractedName: ocr?.extractedName ?? null,
          extractedDob: ocr?.extractedDob ?? null,
          extractedIdNumber: ocr?.extractedIdNumber ?? null,
          fraudIndicators: ocr?.fraudIndicators ?? [],
          status: finalStatus,
          complianceRecordId: complianceId,
        };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),

  /**
   * Get the current KYC session status for the logged-in agent.
   * Returns the most recent session.
   */
  getStatus: protectedProcedure.query(async ({ ctx }) => {
    try {
      const agent = await requireAgent(ctx.req);
      const db = (await getDb())!;
      if (!db) return { hasSession: false, status: null, session: null };

      const [session] = await db
        .select()
        .from(kycSessions)
        .where(eq(kycSessions.agentId, agent.id))
        .orderBy(desc(kycSessions.createdAt))
        .limit(1);

      if (!session) return { hasSession: false, status: null, session: null };

      return {
        hasSession: true,
        status: session.status,
        session: {
          id: session.id,
          status: session.status,
          livenessPassed: session.livenessPassed,
          livenessScore: session.livenessScore
            ? Number(session.livenessScore)
            : null,
          docType: session.docType,
          docExtractedName: session.docExtractedName,
          docExtractedDob: session.docExtractedDob,
          docExtractedIdNumber: session.docExtractedIdNumber,
          docConfidence: session.docConfidence
            ? Number(session.docConfidence)
            : null,
          fraudIndicators: session.docFraudIndicators ?? [],
          complianceRecordId: session.complianceRecordId,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
        },
      };
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message:
          error instanceof Error ? error.message : "Internal server error",
      });
    }
  }),

  /**
   * Admin: list all KYC sessions with pagination.
   */
  listSessions: adminProcedure
    .input(
      z.object({
        page: z.number().int().min(1).default(1),
        pageSize: z.number().int().min(1).max(100).default(20),
        status: z
          .enum([
            "pending",
            "liveness_passed",
            "liveness_failed",
            "document_passed",
            "document_failed",
            // 2026-12-01 (W7-A): canonical enum (was "completed"); manual_review
            // and expired added — see server/lib/kycSessionStatus.ts.
            "verified",
            "rejected",
            "manual_review",
            "expired",
          ])
          .optional(),
      })
    )
    .query(async ({ input }) => {
      try {
        const db = (await getDb())!;
        if (!db)
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "DB unavailable",
          });
        const offset = (input.page - 1) * input.pageSize;

        const rows = await db
          .select()
          .from(kycSessions)
          .orderBy(desc(kycSessions.createdAt))
          .limit(input.pageSize)
          .offset(offset);

        return {
          sessions: rows.map((s: (typeof rows)[number]) => ({
            id: s.id,
            agentId: s.agentId,
            status: s.status,
            livenessPassed: s.livenessPassed,
            livenessScore: s.livenessScore ? Number(s.livenessScore) : null,
            docType: s.docType,
            docExtractedName: s.docExtractedName,
            docExtractedIdNumber: s.docExtractedIdNumber,
            docConfidence: s.docConfidence ? Number(s.docConfidence) : null,
            fraudIndicators: s.docFraudIndicators ?? [],
            complianceRecordId: s.complianceRecordId,
            createdAt: s.createdAt,
          })),
          page: input.page,
          pageSize: input.pageSize,
        };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),

  /**
   * Request a presigned S3 URL for direct KYC document upload.
   * Frontend uploads the document directly to S3, then calls verifyDocument with the S3 key.
   */
  requestDocumentUpload: protectedProcedure
    .input(
      z.object({
        mimeType: z.enum([
          "image/jpeg",
          "image/png",
          "image/webp",
          "application/pdf",
        ]),
        docType: z.enum([
          "NIN",
          "BVN_CARD",
          "PASSPORT",
          "DRIVERS_LICENCE",
          "VOTER_CARD",
        ]),
      })
    )
    .mutation(async ({ input, ctx }) => {
      try {
        const agent = await requireAgent(ctx.req);
        const ext =
          input.mimeType === "application/pdf"
            ? "pdf"
            : input.mimeType === "image/png"
              ? "png"
              : input.mimeType === "image/webp"
                ? "webp"
                : "jpg";
        const fileKey = `kyc-docs/${agent.id}/${input.docType.toLowerCase()}-${Date.now()}.${ext}`;
        try {
          const { storagePut } = await import("../storage.js");
          // Upload a zero-byte placeholder to reserve the key and get the CDN URL
          const { url } = await storagePut(
            fileKey,
            Buffer.alloc(0),
            input.mimeType
          );
          return {
            uploadUrl: url,
            fileKey,
            expiresIn: 3600,
            instructions: `Upload your ${input.docType.replace(/_/g, " ")} document to this URL using HTTP PUT with Content-Type: ${input.mimeType}`,
          };
        } catch {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message:
              "Failed to generate upload URL. Please use base64 upload instead.",
          });
        }
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),

  // ─── Geo-IP Correlation ─────────────────────────────────────────────────────

  /** Correlate a liveness attempt with geo-IP data */
  geoIpCorrelate: protectedProcedure
    .input(
      z.object({
        deviceFingerprint: z.string(),
        clientIp: z.string().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      try {
        const ip =
          input.clientIp ||
          ctx.req?.headers?.["x-forwarded-for"]
            ?.toString()
            ?.split(",")[0]
            ?.trim() ||
          ctx.req?.socket?.remoteAddress ||
          "127.0.0.1";
        const geo = await resolveGeoIp(ip);
        const correlation = await correlateGeoIp(
          ctx.user.id.toString(),
          input.deviceFingerprint,
          geo
        );

        // If high risk, notify admin
        if (correlation.riskScore >= 50) {
          const { notifyOwner } = await import("../_core/notification.js");
          notifyOwner({
            title: `\u26a0\ufe0f High-Risk Geo-IP: ${ctx.user.name || ctx.user.id}`,
            content:
              `User ${ctx.user.id} triggered geo-IP risk score ${correlation.riskScore}/100. ` +
              `Flags: ${correlation.flags.join(", ")}. ` +
              `IP: ${ip}, Country: ${geo.country}, ISP: ${geo.isp}. ` +
              `Review in Admin > Liveness Device Analytics.`,
          }).catch(() => {});
        }

        return {
          riskScore: correlation.riskScore,
          flags: correlation.flags,
          geo: {
            country: geo.country,
            city: geo.city,
            isVpn: geo.isVpn,
            isTor: geo.isTor,
          },
          blocked: correlation.riskScore >= 80,
        };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            error instanceof Error ? error.message : "Internal server error",
        });
      }
    }),

  /** Admin: Get all geo-IP correlations */
  adminGeoCorrelations: adminProcedure.query(async () => {
    return { correlations: await getAllGeoCorrelations() };
  }),

  /** Admin: Get high-risk correlations */
  adminHighRiskGeo: adminProcedure
    .input(z.object({ minRiskScore: z.number().min(0).max(100).default(50) }))
    .query(async ({ input }) => {
      return { correlations: await getHighRiskCorrelations(input.minRiskScore) };
    }),

  /** Admin: Clear geo-IP data for a user (GDPR compliance) */
  adminClearGeoData: adminProcedure
    .input(z.object({ userId: z.string() }))
    .mutation(async ({ input }) => {
      const cleared = await clearGeoIpData(input.userId);
      return {
        cleared,
        message: `Cleared ${cleared} geo-IP record(s) for user ${input.userId}`,
      };
    }),
});
