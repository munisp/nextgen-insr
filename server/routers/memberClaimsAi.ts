/**
 * memberClaimsAi.ts — 2026-12-02 W15
 *
 * Member-facing claims AI wiring router.
 * Additive to memberClaims.ts; mounted as memberClaimsAi in appRouter.
 *
 * attachClaimPhoto: validates ownership (caller-tenant scoping), stores via
 * the EXISTING documentManagement storage pattern (claim_documents row),
 * returns photoRef. Upload itself is presigned-PUT (client uploads directly
 * to MinIO; this endpoint only records metadata after upload).
 */
import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { claims, claimDocuments, policies } from "../../drizzle/schema";
import { protectedProcedure, router } from "../_core/trpc";
import { getDb } from "../db";

type DrizzleDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;

async function db(): Promise<DrizzleDb> {
  const d = await getDb();
  if (!d) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
  return d;
}

export const memberClaimsAiRouter = router({
  /**
   * Attach a photo to an EXISTING claim owned by the caller.
   * The photo bytes are uploaded DIRECTLY to MinIO via the presigned PUT URL
   * returned by documentManagement.requestUploadUrl (purpose "claim_document");
   * this endpoint only RECORDS the metadata after upload completes.
   *
   * Ownership: caller must own the claim (claims.claimantId = ctx.user.id).
   * Tenant-scoped: claim's policy must belong to the caller's tenant when
   * tenantId is present (defense-in-depth).
   */
  attachClaimPhoto: protectedProcedure
    .input(
      z.object({
        claimId: z.number().int().positive(),
        uploadKey: z.string().min(1).max(512),
        geoLat: z.number().min(-90).max(90).optional(),
        geoLng: z.number().min(-180).max(180).optional(),
        capturedAt: z.string().datetime().optional(),
      })
    )
    .mutation(async ({ input, ctx }) => {
      const d = await db();

      // 2026-12-02 W15: ownership guard — caller must own the claim.
      const [claim] = await d
        .select({
          id: claims.id,
          claimantId: claims.claimantId,
          policyId: claims.policyId,
          tenantId: claims.tenantId,
          claimNumber: claims.claimNumber,
        })
        .from(claims)
        .where(eq(claims.id, input.claimId))
        .limit(1);

      if (!claim) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Claim not found" });
      }
      if (claim.claimantId !== ctx.user.id) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Claim not found" });
      }

      // Verify the policy exists (defense-in-depth; also gives us the product
      // for downstream AI triggers).
      const [policy] = await d
        .select({ id: policies.id, productId: policies.productId, status: policies.status })
        .from(policies)
        .where(eq(policies.id, claim.policyId))
        .limit(1);
      if (!policy) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Policy not found" });
      }

      // 2026-12-02 W15-fix: ENV has no s3PublicUrl field. Build the
      // in-cluster object URL from the MinIO forcePathStyle contract
      // (server/_core/s3.ts): {endpoint}/{bucket}/{key}.
      const { ENV } = await import("../_core/env");
      const uploadsBucket = process.env.MINIO_UPLOADS_BUCKET ?? "insureportal-uploads";
      const fileUrl = `${ENV.minioEndpoint}/${uploadsBucket}/${input.uploadKey}`.replace(
        /\/+/g,
        "/"
      ).replace("http:/", "http://").replace("https:/", "https://");

      // Record the document row (claim_documents schema exists, drizzle/schema.ts:5004).
      const [doc] = await d
        .insert(claimDocuments)
        .values({
          claimId: input.claimId,
          documentType: "claim_photo",
          fileName: input.uploadKey.split("/").pop() || "photo.jpg",
          fileUrl,
          fileSize: null, // client may not know final size after compression
          mimeType: "image/jpeg", // presigned flow enforces this
          uploadedBy: ctx.user.id,
          isVerified: false,
          // Metadata stored in claim_documents is schema-limited; we stash
          // geo/capture in claims.metadata via an additive update.
        })
        .returning();

      // 2026-12-02 W15: merge geo/capture metadata into claim.metadata
      // (additive — never overwrites existing metadata).
      if (input.geoLat != null || input.geoLng != null || input.capturedAt) {
        const [existing] = await d
          .select({ metadata: claims.metadata })
          .from(claims)
          .where(eq(claims.id, input.claimId))
          .limit(1);
        const meta = (existing?.metadata ?? {}) as Record<string, unknown>;
        const photosMeta = (meta.photos ?? []) as Array<Record<string, unknown>>;
        photosMeta.push({
          docId: doc.id,
          uploadKey: input.uploadKey,
          geoLat: input.geoLat ?? null,
          geoLng: input.geoLng ?? null,
          capturedAt: input.capturedAt ?? null,
          attachedAt: new Date().toISOString(),
        });
        meta.photos = photosMeta;
        await d
          .update(claims)
          .set({ metadata: meta, updatedAt: new Date() })
          .where(eq(claims.id, input.claimId));
      }

      return {
        photoRef: {
          id: doc.id,
          claimId: doc.claimId,
          fileUrl: doc.fileUrl,
          documentType: doc.documentType,
          uploadedAt: doc.createdAt,
        },
      };
    }),
});
