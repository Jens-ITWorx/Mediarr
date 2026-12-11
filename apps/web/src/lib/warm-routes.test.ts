import { describe, expect, it } from "vitest";
import { shouldWarmRoutes, warmRoutes } from "./warm-routes.js";

describe("route warming (MA038)", () => {
  it("respects save-data and very slow links", () => {
    expect(shouldWarmRoutes(undefined)).toBe(true);
    expect(shouldWarmRoutes({ effectiveType: "4g" })).toBe(true);
    expect(shouldWarmRoutes({ saveData: true })).toBe(false);
    expect(shouldWarmRoutes({ effectiveType: "2g" })).toBe(false);
  });
  it("loads in order and survives a failing chunk", async () => {
    const order: number[] = [];
    const n = await warmRoutes([
      async () => order.push(1),
      async () => {
        throw new Error("gone");
      },
      async () => order.push(3),
    ]);
    expect(n).toBe(2);
    expect(order).toEqual([1, 3]);
  });
});
