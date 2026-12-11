import { describe, expect, it } from "vitest";
import { parseStorageForecast, storageReserveForecast, type StorageForecastPool } from "./storage-forecast.js";

const pool = (patch: Partial<StorageForecastPool> = {}): StorageForecastPool => ({
  device: "device-1", capacityScope: "filesystem", roots: [{ id: "movies", domain: "movie", path: "/media/movies" }],
  totalBytes: 1000, freeBytes: 600, reserveBytes: 100, growthBytesPerDay: 10, daysUntilReserve: 50, ...patch,
});
const at = Date.UTC(2026, 10, 7, 12);

describe("storage reserve forecast", () => {
  it("projects the server's reserve horizon in weeks and dates without mutating evidence", () => {
    const original = pool();
    const before = structuredClone(original);
    expect(storageReserveForecast(original, at)).toEqual({ kind: "estimated", usedPercent: 40, days: 50, weeks: 7.1, date: "2026-12-27T12:00:00.000Z" });
    expect(original).toEqual(before);
  });

  it("keeps pooled capacity separate from a physical filesystem forecast", () => {
    expect(storageReserveForecast(pool({ capacityScope: "pooled" }), at)).toEqual({ kind: "unknown", reason: "pooled", usedPercent: 40 });
  });

  it.each([
    { totalBytes: null }, { totalBytes: 0 }, { totalBytes: Number.NaN }, { freeBytes: null },
    { freeBytes: Number.POSITIVE_INFINITY }, { freeBytes: 1001 }, { reserveBytes: null },
    { capacityScope: "unknown" as const },
  ])("does not invent capacity or a forecast from missing/invalid evidence: %j", patch => {
    expect(storageReserveForecast(pool(patch), at)).toMatchObject({ kind: "unknown", reason: "capacity" });
  });

  it.each([
    { growthBytesPerDay: 0 }, { growthBytesPerDay: null }, { growthBytesPerDay: Number.NaN },
    { daysUntilReserve: null }, { daysUntilReserve: Number.POSITIVE_INFINITY }, { daysUntilReserve: -1 },
  ])("does not translate insufficient growth into zero or infinite weeks: %j", patch => {
    expect(storageReserveForecast(pool(patch), at)).toEqual({ kind: "unknown", reason: "growth", usedPercent: 40 });
  });

  it("distinguishes a reached reserve from the service's rounded-down sub-day forecast", () => {
    expect(storageReserveForecast(pool({ freeBytes: 100, daysUntilReserve: 0, growthBytesPerDay: 0 }), at)).toEqual({ kind: "reached", usedPercent: 90 });
    expect(storageReserveForecast(pool({ freeBytes: 105, daysUntilReserve: 0 }), at)).toMatchObject({ kind: "estimated", days: 0, weeks: 0 });
  });

  it("keeps an unrepresentable date unknown while retaining the supplied horizon", () => {
    expect(storageReserveForecast(pool({ daysUntilReserve: 100_000_001 }), at)).toMatchObject({ kind: "estimated", date: null });
    expect(storageReserveForecast(pool(), Number.NaN)).toMatchObject({ kind: "estimated", date: null });
  });
});

describe("storage budget evidence boundary", () => {
  it("preserves one filesystem with several roots instead of summing its capacity per root", () => {
    const original = pool({ roots: [pool().roots[0]!, { id: "series", domain: "series", path: "/media/series" }] });
    expect(parseStorageForecast({ pools: [original], placement: [] })).toEqual([original]);
    expect(parseStorageForecast({ pools: [] })).toEqual([]);
  });

  it("preserves unknown facts without coercing them to zero", () => {
    const unknown = pool({ capacityScope: "unknown", totalBytes: null, freeBytes: null, reserveBytes: null, growthBytesPerDay: null, daysUntilReserve: null });
    expect(parseStorageForecast({ pools: [unknown] })).toEqual([unknown]);
  });

  it.each([
    null, {}, { pools: null }, { pools: [pool(), pool()] },
    { pools: [pool(), pool({ device: "other-device" })] },
    { pools: [pool({ growthBytesPerDay: Number.NaN })] },
    { pools: [pool({ daysUntilReserve: 1.5 })] },
    { pools: [{ ...pool(), freeBytes: "600" }] },
    { pools: [pool({ roots: [{ id: "movies", domain: "movie", path: "" }] })] },
  ])("rejects malformed or duplicate evidence: %j", value => {
    expect(parseStorageForecast(value)).toBeNull();
  });
});
