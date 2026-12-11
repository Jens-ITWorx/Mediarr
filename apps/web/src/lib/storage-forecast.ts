import { parseFreeSpaceForecast, type FreeSpaceForecast } from "./free-space-forecast.js";

/** Read projection of /storage/budget. Devices already group roots sharing one filesystem. */
export interface StorageForecastPool {
  device: string;
  capacityScope: "filesystem" | "pooled" | "unknown";
  roots: { id: string; domain: string | null; path: string }[];
  totalBytes: number | null;
  freeBytes: number | null;
  reserveBytes: number | null;
  growthBytesPerDay: number | null;
  daysUntilReserve: number | null;
  /** FE004: measured free-space forecast; absent on older servers, null when not applicable */
  freeSpaceForecast?: FreeSpaceForecast | null;
}
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const nonnegative = (value: unknown): value is number | null => value === null || (typeof value === "number" && Number.isFinite(value) && value >= 0);

/** Malformed evidence is an error, never an empty or zero-capacity forecast. */
export function parseStorageForecast(value: unknown): StorageForecastPool[] | null {
  if (!record(value) || !Array.isArray(value.pools)) return null;
  const devices = new Set<string>();
  const roots = new Set<string>();
  const pools: StorageForecastPool[] = [];
  for (const pool of value.pools) {
    if (!record(pool) || typeof pool.device !== "string" || !pool.device.trim() || devices.has(pool.device) ||
      !["filesystem", "pooled", "unknown"].includes(String(pool.capacityScope)) || !Array.isArray(pool.roots) ||
      !nonnegative(pool.totalBytes) || !nonnegative(pool.freeBytes) || !nonnegative(pool.reserveBytes) ||
      !nonnegative(pool.growthBytesPerDay) || !nonnegative(pool.daysUntilReserve) ||
      (pool.daysUntilReserve !== null && !Number.isInteger(pool.daysUntilReserve))) return null;
    const members: StorageForecastPool["roots"] = [];
    for (const root of pool.roots) {
      if (!record(root) || typeof root.id !== "string" || !root.id.trim() || roots.has(root.id) ||
        typeof root.path !== "string" || !root.path.trim() || !(root.domain === null || typeof root.domain === "string")) return null;
      roots.add(root.id);
      members.push({ id: root.id, path: root.path, domain: root.domain });
    }
    devices.add(pool.device);
    const measured = parseFreeSpaceForecast(pool.freeSpaceForecast);
    pools.push({ device: pool.device, capacityScope: pool.capacityScope as StorageForecastPool["capacityScope"], roots: members,
      totalBytes: pool.totalBytes, freeBytes: pool.freeBytes, reserveBytes: pool.reserveBytes,
      growthBytesPerDay: pool.growthBytesPerDay, daysUntilReserve: pool.daysUntilReserve,
      ...(measured !== undefined ? { freeSpaceForecast: measured } : {}) });
  }
  return pools;
}

export type StorageReserveForecast =
  | { kind: "unknown"; reason: "capacity" | "pooled" | "growth"; usedPercent: number | null }
  | { kind: "reached"; usedPercent: number }
  | { kind: "estimated"; usedPercent: number; days: number; weeks: number; date: string | null };

/** Forecast the existing reserve, not an exact disk-full date or all-system net growth. */
export function storageReserveForecast(pool: StorageForecastPool, observedAt: number): StorageReserveForecast {
  const { totalBytes: total, freeBytes: free, reserveBytes: reserve, growthBytesPerDay: growth, daysUntilReserve: days } = pool;
  const capacity = total !== null && Number.isFinite(total) && total > 0 && free !== null && Number.isFinite(free) && free >= 0 && free <= total;
  const usedPercent = capacity ? Math.round((1 - free! / total!) * 100) : null;
  if (pool.capacityScope === "pooled") return { kind: "unknown", reason: "pooled", usedPercent };
  if (pool.capacityScope !== "filesystem" || !capacity || reserve === null || !Number.isFinite(reserve) || reserve < 0)
    return { kind: "unknown", reason: "capacity", usedPercent };
  if (free! <= reserve) return { kind: "reached", usedPercent: usedPercent! };
  if (growth === null || !Number.isFinite(growth) || growth <= 0 || days === null || !Number.isInteger(days) || days < 0)
    return { kind: "unknown", reason: "growth", usedPercent };
  // The service rounds down: zero days with positive headroom means less than a day, not reached.
  const at = new Date(observedAt);
  at.setDate(at.getDate() + days);
  return { kind: "estimated", usedPercent: usedPercent!, days, weeks: Math.round(days / 7 * 10) / 10,
    date: Number.isFinite(at.getTime()) ? at.toISOString() : null };
}
