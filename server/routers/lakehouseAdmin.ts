/**
 * Lakehouse Admin Router — W17-A
 * 2026-12-02 W17-A: additive router exposing lakehouse freshness and bronze lag
 * to admin users. Registered in server/routers.ts (additive).
 */

import { z } from "zod";
import { router, adminProcedure } from "../_core/trpc";
import { getLakehouseStatus, lakehouseStatusInput } from "../lib/lakehouseStatus";

export const lakehouseAdminRouter = router({
  status: adminProcedure
    .input(lakehouseStatusInput)
    .query(async ({ input }) => {
      return getLakehouseStatus(input);
    }),
});
