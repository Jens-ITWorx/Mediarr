import { randomUUID } from "node:crypto";
import { statfs } from "node:fs/promises";
import { nowIso, type Db } from "@mediarr/database";
import type { RegisteredRoot } from "@mediarr/storage";

/**
 * FE004 — "disk full in N days" from measured free space. The scheduled `storage.sample` job
 * (shared job engine, no domain scheduler) records the free space of every registered library
 * root; the forecast is a least-squares fit over the last 30 days of those measurements. With too
 * few measurements the forecast says so instead of guessing. Read-only towards the filesystem.
 */
export const FORECAST_WINDOW_DAYS = 30;
/** At least this many measurements, spread over at least MIN_SPAN_DAYS, before a forecast is given. */
export const MIN_SAMPLES = 4;
export const MIN_SPAN_DAYS = 3;
/** Free space shrinking slower than this is "stable" (measurement noise, logs, metadata). */
export const STABLE_BYTES_PER_DAY = 64 * 1024 ** 2;
/** Measurements older than this are removed by the sampler itself (own bookkeeping only). */
export const SAMPLE_RETENTION_DAYS = 120;
const STATFS_TIMEOUT_MS = 5000;

export type FreeSpaceForecast =
  | { state: "insufficient"; samples: number; spanDays: number; needed: number }
  | { state: "stable"; samples: number; spanDays: number; bytesPerDay: number }
  | {
      state: "filling";
      samples: number;
      spanDays: number;
      /** free space consumed per day (positive) */
      bytesPerDay: number;
      daysUntilFull: number;
      fullAt: string;
    };

export interface CapacitySample {
  sampledAt: string;
  freeBytes: number;
}

/** Pure: fit free space over time and project when it reaches zero. */
export function forecastFreeSpace(samples: CapacitySample[], now: Date): FreeSpaceForecast {
  const since = now.getTime() - FORECAST_WINDOW_DAYS * 86_400_000;
  const points = samples
    .map((sample) => ({ t: Date.parse(sample.sampledAt), free: Number(sample.freeBytes) }))
    .filter((point) => Number.isFinite(point.t) && Number.isFinite(point.free) && point.t >= since && point.t <= now.getTime())
    .sort((a, b) => a.t - b.t);
  const spanDays = points.length > 1 ? (points[points.length - 1]!.t - points[0]!.t) / 86_400_000 : 0;
  const rounded = Math.round(spanDays * 10) / 10;
  if (points.length < MIN_SAMPLES || spanDays < MIN_SPAN_DAYS)
    return { state: "insufficient", samples: points.length, spanDays: rounded, needed: MIN_SAMPLES };
  const xs = points.map((point) => (point.t - points[0]!.t) / 86_400_000);
  const meanX = xs.reduce((sum, x) => sum + x, 0) / xs.length;
  const meanY = points.reduce((sum, point) => sum + point.free, 0) / points.length;
  let numerator = 0;
  let denominator = 0;
  xs.forEach((x, index) => {
    numerator += (x - meanX) * (points[index]!.free - meanY);
    denominator += (x - meanX) ** 2;
  });
  const slope = denominator > 0 ? numerator / denominator : 0;
  const consumption = Math.round(-slope);
  if (consumption < STABLE_BYTES_PER_DAY)
    return { state: "stable", samples: points.length, spanDays: rounded, bytesPerDay: Math.max(0, consumption) };
  const latestFree = points[points.length - 1]!.free;
  const daysUntilFull = Math.max(0, Math.floor(latestFree / consumption));
  return {
    state: "filling",
    samples: points.length,
    spanDays: rounded,
    bytesPerDay: consumption,
    daysUntilFull,
    fullAt: new Date(now.getTime() + daysUntilFull * 86_400_000).toISOString(),
  };
}

type StatFs = (
  dir: string
) => Promise<{ bavail: number | bigint; blocks: number | bigint; bsize: number | bigint }>;

function withTimeout<T>(promise: Promise<T>): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise.catch(() => null).finally(() => clearTimeout(timer)),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), STATFS_TIMEOUT_MS);
    }),
  ]);
}

/** The `storage.sample` job body: one measurement per reachable library root. */
export async function recordStorageSamples(deps: {
  db: Db;
  roots: RegisteredRoot[];
  statFs?: StatFs;
  now?: Date;
}): Promise<{ recorded: number; unreachable: number }> {
  const fsStat = deps.statFs ?? ((dir: string) => statfs(dir));
  const at = deps.now ? deps.now.toISOString() : nowIso();
  let recorded = 0;
  let unreachable = 0;
  for (const root of deps.roots.filter((entry) => entry.kind === "library")) {
    const fs = await withTimeout(fsStat(root.path));
    const total = fs ? Number(fs.blocks) * Number(fs.bsize) : NaN;
    const free = fs ? Number(fs.bavail) * Number(fs.bsize) : NaN;
    if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(free)) {
      unreachable++;
      continue;
    }
    await deps.db
      .insertInto("storage_capacity_samples")
      .values({
        id: randomUUID(),
        root_id: root.id,
        root_path: root.path,
        total_bytes: total,
        free_bytes: free,
        sampled_at: at,
      })
      .execute();
    recorded++;
  }
  const cut = new Date(Date.parse(at) - SAMPLE_RETENTION_DAYS * 86_400_000).toISOString();
  await deps.db.deleteFrom("storage_capacity_samples").where("sampled_at", "<", cut).execute();
  return { recorded, unreachable };
}

/** Recent measurements per root id (the forecast window only), oldest first. */
export async function readCapacitySamples(
  db: Db,
  rootIds: string[],
  now: Date
): Promise<Map<string, CapacitySample[]>> {
  const out = new Map<string, CapacitySample[]>();
  if (rootIds.length === 0) return out;
  const since = new Date(now.getTime() - FORECAST_WINDOW_DAYS * 86_400_000).toISOString();
  const rows = await db
    .selectFrom("storage_capacity_samples")
    .select(["root_id", "free_bytes", "sampled_at"])
    .where("root_id", "in", rootIds)
    .where("sampled_at", ">=", since)
    .orderBy("sampled_at")
    .limit(10_000)
    .execute();
  for (const row of rows) {
    const list = out.get(row.root_id) ?? [];
    list.push({ sampledAt: row.sampled_at, freeBytes: Number(row.free_bytes) });
    out.set(row.root_id, list);
  }
  return out;
}
