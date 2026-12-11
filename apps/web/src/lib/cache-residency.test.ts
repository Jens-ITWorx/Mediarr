import { describe, expect, it } from "vitest";
import { describeMover, readCacheResidency } from "./cache-residency.js";

describe("FE120 cache residency", () => {
  it("reads the configured and the unconfigured answer", () => {
    expect(readCacheResidency({ version: 1, configured: false, items: [], moverSchedule: null, moverRunning: null }).configured).toBe(false);
    const parsed = readCacheResidency({
      version: 1,
      configured: true,
      moverSchedule: "40 3 * * *",
      moverRunning: false,
      windowDays: 14,
      checked: 3,
      onCacheFiles: 1,
      onCacheBytes: 100,
      items: [{ fileId: "f", title: "A", owner: { kind: "movie", id: "m" }, sizeBytes: 100, discoveredAt: "x" }, { nope: 1 }],
    });
    expect(parsed.items).toHaveLength(1);
    expect(() => readCacheResidency({ version: 1, items: [] })).toThrow();
  });

  it("words the common mover schedules and falls back to the cron line", () => {
    expect(describeMover("40 3 * * *")).toContain("03:40");
    expect(describeMover("5 * * * *")).toContain("05");
    expect(describeMover("0 4 * * 1")).toContain("04:00");
    expect(describeMover("*/5 1-3 * * *")).toContain("*/5 1-3 * * *");
    expect(describeMover(null)).not.toContain("*");
  });
});
