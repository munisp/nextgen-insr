/**
 * Lakehouse admin router vitest — shape check only.
 * 2026-12-02 W17-A
 */

import { describe, it, expect } from "vitest";
import { lakehouseStatusInput } from "../../lib/lakehouseStatus";

describe("lakehouseStatusInput", () => {
  it("accepts default", () => {
    const parsed = lakehouseStatusInput.parse({});
    expect(parsed.staleHours).toBe(24);
  });

  it("accepts custom staleHours", () => {
    const parsed = lakehouseStatusInput.parse({ staleHours: 48 });
    expect(parsed.staleHours).toBe(48);
  });
});
