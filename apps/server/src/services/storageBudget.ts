import { statfs, stat } from "node:fs/promises";
import path from "node:path";
import { sql, type Db } from "@mediarr/database";
import {
  observeCapacityScope,
  type CapacityScope,
  type CapacityReason,
  type RegisteredRoot,
} from "@mediarr/storage";
import { forecastFreeSpace, readCapacitySamples, type FreeSpaceForecast } from "./storageSamples.js";

/**
 * Storage placement & budget (master TODO 357), read-only. Each registered library root is grouped
 * into a pool by its filesystem device; per pool Mediarr reports capacity, free space, a reserve,
 * the growth rate of files Mediarr placed there over the last 30 days and the days until the pool
 * would cross its reserve. Placement advice names, per domain, the pool with the most headroom.
 * Nothing is moved: this answers "where should new media go and when does it run out?".
 */
const GROWTH_DAYS = 30;
/** Keep this share of a pool free (cache pools / Unraid share floors behave badly near full). */
const RESERVE_RATIO = 0.05;
const MIN_RESERVE_BYTES = 20 * 1024 ** 3;

/** Free-space reserve of a filesystem: 5% of its size, at least 20 GiB. */
export function storageReserveBytes(totalBytes: number): number {
  return Math.max(MIN_RESERVE_BYTES, Math.round(totalBytes * RESERVE_RATIO));
}

/**
 * Whether the filesystem holding `filePath` is below its reserve (the budget's "low" state).
 * Unreadable filesystems report no pressure, so storage-pressure retention never acts on them.
 */
export async function storagePressureAt(
  filePath: string,
  fsStat: StatFs = (dir) => statfs(dir)
): Promise<boolean> {
  const fs = await fsStat(path.dirname(filePath)).catch(() => null);
  if (!fs) return false;
  const total = Number(fs.blocks) * Number(fs.bsize);
  const free = Number(fs.bavail) * Number(fs.bsize);
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(free)) return false;
  return free - storageReserveBytes(total) <= 0;
}

export type StorageTier = "hot" | "cold";
export const STORAGE_TIERS_KEY = "storage.tiers";

/** Operator-set tier per pool device (TODO 357); absent = untiered. */
export async function readStorageTiers(db: Db): Promise<Record<string, StorageTier>> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", STORAGE_TIERS_KEY)
    .executeTakeFirst();
  try {
    const value = JSON.parse(row?.value ?? "{}") as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(value).filter(
        (entry): entry is [string, StorageTier] => entry[1] === "hot" || entry[1] === "cold"
      )
    );
  } catch {
    return {};
  }
}

export async function writeStorageTier(db: Db, device: string, tier: StorageTier | null) {
  const tiers = await readStorageTiers(db);
  if (tier) tiers[device] = tier;
  else delete tiers[device];
  const value = JSON.stringify(tiers);
  const at = new Date().toISOString();
  await db
    .insertInto("app_settings")
    .values({ key: STORAGE_TIERS_KEY, value, updated_at: at })
    .onConflict((conflict) => conflict.column("key").doUpdateSet({ value, updated_at: at }))
    .execute();
}

export interface StoragePool {
  device: string;
  capacityScope: CapacityScope;
  capacityReason: CapacityReason;
  /** hot pools take new media first; cold pools hold the long tail (advice only, nothing moves) */
  tier: StorageTier | null;
  roots: { id: string; domain: string | null; path: string }[];
  totalBytes: number | null;
  freeBytes: number | null;
  reserveBytes: number | null;
  growthBytesPerDay: number;
  daysUntilReserve: number | null;
  /** VI068: days until the free space is used up at the 30-day growth rate (filesystem scope only) */
  daysUntilFull?: number | null;
  /** VI067: bytes of present library files per media domain on this pool (null domain = unassigned) */
  usage?: { domain: string | null; bytes: number }[];
  /** FE004: forecast fitted on measured free space (storage.sample); null when capacity is not per filesystem */
  freeSpaceForecast?: FreeSpaceForecast | null;
  state: "ok" | "watch" | "low" | "unknown";
}

export interface StorageBudget {
  pools: StoragePool[];
  placement: { domain: string; device: string; path: string; reason: string }[];
}

type StatFs = (
  dir: string
) => Promise<{ bavail: number | bigint; blocks: number | bigint; bsize: number | bigint }>;
type StatDev = (dir: string) => Promise<{ dev: number | bigint }>;

const rootPrefix = (rootPath: string) => rootPath.replace(/\\/g, "/").replace(/\/+$/, "") + "/";

/**
 * AU perf (P2): present bytes under each root, and the part discovered since `since`, in ONE scan of
 * `file_assets`. The prefix test (`substr(replace(path))`) cannot use an index, so the former two
 * queries per root meant two full-table scans per root. Same exact-prefix semantics (no LIKE
 * wildcards or escapes, same on SQLite and PostgreSQL); nested or repeated roots each count their
 * own files, as before.
 *
 * "Recent" is growth: a file Mediarr discovered in the window whose own modification time is also in
 * the window. A first scan of an existing library (or a rescan after a mount renumbered) discovers
 * years-old files; counting those as growth made the forecast run out of space weeks early. A file
 * without a recorded mtime still counts by its discovery time; an mtime in the future does not count.
 */
export async function presentBytesPerRoot(
  db: Db,
  rootPaths: readonly string[],
  since: string,
  until: string = new Date().toISOString()
): Promise<Map<string, { used: number; recent: number }>> {
  const prefixes = [...new Set(rootPaths.map(rootPrefix))];
  const result = new Map<string, { used: number; recent: number }>();
  // Bounded parameter count per statement; a library has a handful of roots.
  for (let start = 0; start < prefixes.length; start += 50) {
    const chunk = prefixes.slice(start, start + 50);
    const matches = (prefix: string) => sql<boolean>`substr(f.p, 1, ${prefix.length}) = ${prefix}`;
    const recent = sql<boolean>`f.discovered_at >= ${since} and (f.mtime is null or (f.mtime >= ${since} and f.mtime <= ${until}))`;
    const columns = chunk.flatMap((prefix, index) => [
      sql`coalesce(sum(case when ${matches(prefix)} then f.size_bytes end), 0) as ${sql.ref(`u${index}`)}`,
      sql`coalesce(sum(case when ${matches(prefix)} and ${recent} then f.size_bytes end), 0) as ${sql.ref(`g${index}`)}`,
    ]);
    const row = (
      await sql<Record<string, number | string | null>>`select ${sql.join(columns)}
        from (select replace(path, ${"\\"}, '/') as p, size_bytes, discovered_at, mtime from file_assets where missing_since is null) f`.execute(db)
    ).rows[0];
    chunk.forEach((prefix, index) =>
      result.set(prefix, { used: Number(row?.[`u${index}`] ?? 0), recent: Number(row?.[`g${index}`] ?? 0) })
    );
  }
  return result;
}

export async function storageBudget(deps: {
  db: Db;
  roots: RegisteredRoot[];
  now?: Date;
  statFs?: StatFs;
  statDev?: StatDev;
  capacityScope?: (dir: string) => Promise<CapacityScope>;
}): Promise<StorageBudget> {
  const now = deps.now ?? new Date();
  const fsStat = deps.statFs ?? ((dir) => statfs(dir));
  const devStat = deps.statDev ?? ((dir) => stat(dir));
  const libraries = deps.roots.filter((root) => root.kind === "library");
  const tiers = await readStorageTiers(deps.db);
  const pools = new Map<string, StoragePool>();
  for (const root of libraries) {
    const scope = await (deps.capacityScope ?? observeCapacityScope)(root.path);
    const device = await devStat(root.path)
      .then((info) => String(info.dev))
      .catch(() => `unavailable:${root.path}`);
    let pool = pools.get(device);
    if (!pool) {
      const fs = device.startsWith("unavailable:")
        ? null
        : await fsStat(root.path).catch(() => null);
      const totalBytes = fs ? Number(fs.blocks) * Number(fs.bsize) : null;
      const freeBytes = fs ? Number(fs.bavail) * Number(fs.bsize) : null;
      pool = {
        device,
        capacityScope: fs === null ? "unknown" : scope,
        capacityReason:
          fs === null || scope === "unknown"
            ? "capacity-unavailable"
            : scope === "pooled"
              ? "shfs-placement-unknown"
              : null,
        tier: tiers[device] ?? null,
        roots: [],
        totalBytes,
        freeBytes,
        reserveBytes: totalBytes === null ? null : storageReserveBytes(totalBytes),
        growthBytesPerDay: 0,
        daysUntilReserve: null,
        state: "unknown",
      };
      pools.set(device, pool);
    }
    // One virtual device may expose several mount views; never let its first root hide uncertainty.
    if (scope !== "filesystem" && pool.capacityScope === "filesystem") {
      pool.capacityScope = scope;
      pool.capacityReason = scope === "pooled" ? "shfs-placement-unknown" : "capacity-unavailable";
    }
    pool.roots.push({ id: root.id, domain: root.domain ?? null, path: root.path });
  }

  // Growth: bytes of present files Mediarr discovered under each pool's roots in the window.
  const since = new Date(now.getTime() - GROWTH_DAYS * 86_400_000).toISOString();
  const rootBytes = await presentBytesPerRoot(
    deps.db,
    [...pools.values()].flatMap((pool) => pool.roots.map((root) => root.path)),
    since,
    now.toISOString()
  );
  for (const pool of pools.values()) {
    let bytes = 0;
    const usage = new Map<string | null, number>();
    // Several roots can name one folder (series and episode both use the series root). Count each
    // folder once, under the first root that names it, or usage and growth double.
    const counted = new Set<string>();
    for (const root of pool.roots) {
      const prefix = rootPrefix(root.path);
      if (counted.has(prefix)) continue;
      counted.add(prefix);
      const measured = rootBytes.get(rootPrefix(root.path)) ?? { used: 0, recent: 0 };
      // VI067: everything present under this root, attributed to the root's media domain
      const domain = root.domain ?? null;
      usage.set(domain, (usage.get(domain) ?? 0) + measured.used);
      bytes += measured.recent;
    }
    pool.growthBytesPerDay = Math.round(bytes / GROWTH_DAYS);
    pool.usage = [...usage.entries()]
      .map(([domain, used]) => ({ domain, bytes: used }))
      .sort((a, b) => b.bytes - a.bytes);
    pool.daysUntilFull =
      pool.capacityScope === "filesystem" && pool.freeBytes !== null && pool.growthBytesPerDay > 0
        ? Math.floor(pool.freeBytes / pool.growthBytesPerDay)
        : null;
    if (
      pool.capacityScope === "filesystem" &&
      pool.freeBytes !== null &&
      pool.reserveBytes !== null
    ) {
      const headroom = pool.freeBytes - pool.reserveBytes;
      pool.daysUntilReserve =
        headroom <= 0
          ? 0
          : pool.growthBytesPerDay > 0
            ? Math.floor(headroom / pool.growthBytesPerDay)
            : null;
      pool.state =
        headroom <= 0
          ? "low"
          : pool.daysUntilReserve !== null && pool.daysUntilReserve < 30
            ? "watch"
            : "ok";
    }
  }

  // FE004: measured free-space trend. Only a per-filesystem capacity is meaningful to extrapolate;
  // the root with the most measurements in the pool speaks for the pool (same filesystem).
  const samples = await readCapacitySamples(deps.db, libraries.map((root) => root.id), now);
  for (const pool of pools.values()) {
    if (pool.capacityScope !== "filesystem") {
      pool.freeSpaceForecast = null;
      continue;
    }
    const best = pool.roots
      .map((root) => samples.get(root.id) ?? [])
      .sort((a, b) => b.length - a.length)[0] ?? [];
    pool.freeSpaceForecast = forecastFreeSpace(best, now);
  }

  // Placement: per domain, the pool (among those already serving it) with the most headroom.
  const placement: StorageBudget["placement"] = [];
  const domains = [
    ...new Set(libraries.map((root) => root.domain).filter((d): d is string => Boolean(d))),
  ];
  for (const domain of domains) {
    const candidates = [...pools.values()]
      .filter(
        (pool) =>
          pool.capacityScope === "filesystem" &&
          pool.roots.some((root) => root.domain === domain) &&
          pool.freeBytes !== null
      )
      // new media goes to a hot pool that still has headroom, then by headroom (cold pools last)
      .sort((a, b) => {
        const room = (pool: StoragePool) => pool.freeBytes! - pool.reserveBytes!;
        const rank = (pool: StoragePool) =>
          pool.tier === "hot" && room(pool) > 0 ? 0 : pool.tier === "cold" ? 2 : 1;
        return rank(a) - rank(b) || room(b) - room(a);
      });
    const best = candidates[0];
    if (!best) continue;
    const root = best.roots.find((entry) => entry.domain === domain)!;
    placement.push({
      domain,
      device: best.device,
      path: path.normalize(root.path),
      reason:
        best.state === "low"
          ? "Every pool serving this domain is below its reserve; free space before adding more."
          : best.tier === "hot" && candidates.length > 1
            ? "Hot pool with headroom: new media for this domain goes here first."
            : candidates.length > 1
              ? "Most headroom among the pools serving this domain."
              : "The only pool serving this domain.",
    });
  }
  // A root whose folder cannot be read and that holds no known files is a default that was never
  // created (a domain not in use). It has nothing to budget; listing it as an unknown pool only adds
  // noise. A missing root that still holds files stays listed: that is a disconnected mount.
  const listed = [...pools.values()].filter(
    (pool) =>
      !(pool.device.startsWith("unavailable:") && (pool.usage ?? []).every((entry) => entry.bytes === 0))
  );
  return { pools: listed, placement };
}
