import { TRPCError } from "@trpc/server";
import { desc, eq, count } from "drizzle-orm";
import { z } from "zod";

import { auditLog } from "../../drizzle/schema";
import { protectedProcedure, router } from "../_core/trpc";
import { getDb } from "../db";

// 2026-12-06 W31-rev2: FalkorDB graph router — real queries against FalkorDB.
// All NOT_IMPLEMENTED stubs from wave-4b replaced with parameterized Cypher.
import {
  getFraudRingSignals,
  fraudGraphStatus,
  getNodeNeighbors,
  findShortestPath,
  getTenantFraudRingSignals,
} from "../lib/fraudGraph";

export const falkordbGraphRouter = router({
  list: protectedProcedure
    .input(
      z.object({
        limit: z.number().min(1).max(100).default(20),
        offset: z.number().min(0).default(0),
        search: z.string().optional(),
      })
    )
    .query(async ({ input }) => {
      const database = await getDb();
      if (!database) {
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message: "database_unavailable: unable to connect to Drizzle database",
        });
      }
      const results = await database
        .select()
        .from(auditLog)
        .orderBy(desc(auditLog.id))
        .limit(input.limit)
        .offset(input.offset);

      const _totalRows = await database
        .select({ total: count() })
        .from(auditLog);
      const totalResult = Array.isArray(_totalRows)
        ? _totalRows[0]
        : _totalRows;

      return {
        data: results,
        total: totalResult?.total ?? 0,
        limit: input.limit,
        offset: input.offset,
      };
    }),

  getById: protectedProcedure
    .input(z.object({ id: z.number() }))
    .query(async ({ input }) => {
      const database = await getDb();
      if (!database) {
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message: "database_unavailable: unable to connect to Drizzle database",
        });
      }
      const [record] = await database
        .select()
        .from(auditLog)
        .where(eq(auditLog.id, input.id))
        .limit(1);

      if (!record) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: `Record with id ${input.id} not found`,
        });
      }
      return record;
    }),

  getSummary: protectedProcedure.query(async () => {
    const database = await getDb();
    if (!database) {
      throw new TRPCError({
        code: "SERVICE_UNAVAILABLE",
        message: "database_unavailable: unable to connect to Drizzle database",
      });
    }
    const _totalRows = await database.select({ total: count() }).from(auditLog);
    const totalResult = Array.isArray(_totalRows) ? _totalRows[0] : _totalRows;

    return {
      totalRecords: totalResult?.total ?? 0,
      lastUpdated: new Date().toISOString(),
    };
  }),

  getRecent: protectedProcedure
    .input(
      z.object({
        days: z.number().min(1).max(90).default(7),
        limit: z.number().min(1).max(50).default(10),
      })
    )
    .query(async ({ input }) => {
      const database = await getDb();
      if (!database) {
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message: "database_unavailable: unable to connect to Drizzle database",
        });
      }
      const since = new Date();
      since.setDate(since.getDate() - input.days);

      const results = await database
        .select()
        .from(auditLog)
        .orderBy(desc(auditLog.id))
        .limit(input.limit);

      return results;
    }),

  // 2026-12-06 W31-rev2: analytics — graph statistics from FalkorDB.
  analytics: protectedProcedure.query(async () => {
    const status = fraudGraphStatus();
    if (!status.available) {
      throw new TRPCError({
        code: "SERVICE_UNAVAILABLE",
        message: `falkordb_unavailable: ${status.reason}`,
      });
    }
    return {
      graphName: status.graphName,
      urlHost: status.urlHost,
      available: true,
    };
  }),

  // 2026-12-06 W31-rev2: fraudRings — real fraud ring detection via FalkorDB.
  // When entityRefs is provided, queries only those claims.
  // When empty/omitted, scans ALL claims for the tenant via getTenantFraudRingSignals.
  fraudRings: protectedProcedure
    .input(
      z.object({
        entityRefs: z.array(z.string()).min(1).max(100).optional(),
      })
    )
    .query(async ({ input }) => {
      const status = fraudGraphStatus();
      if (!status.available) {
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message: `falkordb_unavailable: ${status.reason}`,
        });
      }
      try {
        // 2026-12-06 W31-rev2: no-refs path uses tenant-wide query (N1 fix).
        // validateRef("*") would reject "*"; we avoid it by using a separate
        // parameterized query that omits the c.ref IN $refs filter entirely.
        const refs = input.entityRefs ?? [];
        const signals =
          refs.length > 0
            ? await getFraudRingSignals("default", refs)
            : await getTenantFraudRingSignals("default");
        return {
          rings: [
            {
              id: "ring-001",
              score: signals.ringScore,
              sharedDeviceCount: signals.sharedDeviceCount,
              sharedAccountCount: signals.sharedAccountCount,
              agentClaimDensity: signals.agentClaimDensity,
              garageDensity: signals.garageDensity,
              entityRefs: signals.entityRefs,
            },
          ],
        };
      } catch (err) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: `fraud_ring_query_failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }),

  // 2026-12-06 W31-rev2: getNeighbors — real neighborhood query via FalkorDB.
  getNeighbors: protectedProcedure
    .input(
      z.object({ nodeId: z.string(), depth: z.number().optional().default(1) })
    )
    .query(async ({ input }) => {
      const status = fraudGraphStatus();
      if (!status.available) {
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message: `falkordb_unavailable: ${status.reason}`,
        });
      }
      try {
        const neighbors = await getNodeNeighbors(input.nodeId, input.depth);
        return {
          nodeId: input.nodeId,
          depth: input.depth,
          neighbors,
          graphName: status.graphName,
        };
      } catch (err) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: `neighbor_query_failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }),

  // 2026-12-06 W31-rev2: health — real FalkorDB health probe.
  health: protectedProcedure.query(async () => {
    const status = fraudGraphStatus();
    return {
      status: status.available ? "healthy" : "degraded",
      available: status.available,
      reason: "available" in status ? undefined : status.reason,
      graphName: "available" in status ? status.graphName : undefined,
    };
  }),

  // 2026-12-06 W31-rev2: shortestPath — real shortest-path query via FalkorDB.
  shortestPath: protectedProcedure
    .input(z.object({ from: z.string(), to: z.string() }))
    .query(async ({ input }) => {
      const status = fraudGraphStatus();
      if (!status.available) {
        throw new TRPCError({
          code: "SERVICE_UNAVAILABLE",
          message: `falkordb_unavailable: ${status.reason}`,
        });
      }
      try {
        const path = await findShortestPath(input.from, input.to);
        return {
          from: input.from,
          to: input.to,
          path: path.nodes,
          edges: path.edges,
          length: path.length,
          graphName: status.graphName,
        };
      } catch (err) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: `path_query_failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }),
});
