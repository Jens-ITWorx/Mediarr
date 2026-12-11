import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { sql, type Db } from "@mediarr/database";
import { ownerOfFileAsset } from "./transcodeProblems.js";

/**
 * FE120: which recently imported files still sit on the Unraid cache pool and when the mover runs.
 * Inside a container Mediarr only sees the user share (/mnt/user), so this works only when the
 * owner mounts the cache pool read-only and names it:
 *   MEDIARR_UNRAID_CACHE_MAP   → "<library path>=<cache view path>" pairs separated by ";"
 *                                (e.g. "/media=/unraid-cache/media")
 *   MEDIARR_UNRAID_STATE_DIR   → the host's /var/local/emhttp (var.ini holds the mover schedule)
 *   MEDIARR_UNRAID_MOVER_PID   → the host's mover pid file (present while the mover runs)
 * Without the map nothing is guessed. Only `stat` and reads; nothing on the array is touched.
 */

export interface CacheMapping {
  library: string;
  cache: string;
}

const norm = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");

export function parseCacheMap(raw: string | undefined): CacheMapping[] {
  if (!raw) return [];
  return raw
    .split(";")
    .map((pair) => pair.split("="))
    .filter((parts) => parts.length === 2 && parts[0]!.trim().startsWith("/") && parts[1]!.trim().startsWith("/"))
    .map(([library, cache]) => ({ library: norm(library!.trim()), cache: norm(cache!.trim()) }))
    .sort((a, b) => b.library.length - a.library.length);
}

/** Where the cache copy of a library file would be, or null when no mapping covers it. */
export function cachePathFor(filePath: string, mappings: readonly CacheMapping[]): string | null {
  const target = norm(filePath);
  for (const mapping of mappings) {
    if (target === mapping.library || target.startsWith(`${mapping.library}/`)) {
      const rest = target.slice(mapping.library.length);
      if (rest.split("/").includes("..")) return null;
      return `${mapping.cache}${rest}`;
    }
  }
  return null;
}

/** The mover schedule from var.ini (`shareMoverSchedule`, a cron line), or null. */
export function parseMoverSchedule(varIni: string): string | null {
  for (const line of varIni.split(/\r?\n/)) {
    const match = /^shareMoverSchedule="?([^"]*)"?$/.exec(line.trim());
    if (match && match[1]!.trim()) return match[1]!.trim();
  }
  return null;
}

/** "daily at 03:40" style facts for the common cron shapes; anything else stays the raw line. */
export function describeMoverSchedule(cron: string): { kind: "daily" | "hourly" | "weekly" | "monthly" | "custom"; time: string | null; day: number | null } {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return { kind: "custom", time: null, day: null };
  const [minute, hour, dom, month, dow] = parts as [string, string, string, string, string];
  const clock = /^\d{1,2}$/.test(minute) && /^\d{1,2}$/.test(hour) ? `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}` : null;
  if (/^\d{1,2}$/.test(minute) && hour === "*" && dom === "*" && month === "*" && dow === "*") return { kind: "hourly", time: `:${minute.padStart(2, "0")}`, day: null };
  if (!clock || month !== "*") return { kind: "custom", time: null, day: null };
  if (dom === "*" && dow === "*") return { kind: "daily", time: clock, day: null };
  if (dom === "*" && /^[0-7]$/.test(dow)) return { kind: "weekly", time: clock, day: Number(dow) % 7 };
  if (/^\d{1,2}$/.test(dom) && dow === "*") return { kind: "monthly", time: clock, day: Number(dom) };
  return { kind: "custom", time: null, day: null };
}

export interface CacheResidencyItem {
  fileId: string;
  title: string | null;
  owner: { kind: "movie" | "series"; id: string } | null;
  sizeBytes: number;
  discoveredAt: string;
  onCache: boolean;
}

export interface CacheResidency {
  version: 1;
  configured: boolean;
  moverSchedule: string | null;
  moverRunning: boolean | null;
  windowDays: number;
  checked: number;
  onCacheFiles: number;
  onCacheBytes: number;
  items: CacheResidencyItem[];
}

const WINDOW_DAYS = 14;
const MAX_FILES = 300;

export async function cacheResidency(
  db: Db,
  options: {
    adult: boolean;
    env?: { cacheMap?: string | undefined; stateDir?: string | undefined; moverPid?: string | undefined };
    exists?: (filePath: string) => Promise<boolean>;
    now?: Date;
  }
): Promise<CacheResidency> {
  const env = options.env ?? {
    cacheMap: process.env.MEDIARR_UNRAID_CACHE_MAP,
    stateDir: process.env.MEDIARR_UNRAID_STATE_DIR,
    moverPid: process.env.MEDIARR_UNRAID_MOVER_PID,
  };
  const exists =
    options.exists ??
    (async (filePath: string) => Boolean(await stat(filePath).then((info) => info.isFile()).catch(() => false)));
  const mappings = parseCacheMap(env.cacheMap);
  const varIni = env.stateDir ? await readFile(path.join(env.stateDir, "var.ini"), "utf8").catch(() => null) : null;
  const moverSchedule = varIni ? parseMoverSchedule(varIni) : null;
  const moverRunning = env.moverPid ? await exists(env.moverPid) : null;
  const base: CacheResidency = {
    version: 1,
    configured: mappings.length > 0,
    moverSchedule,
    moverRunning,
    windowDays: WINDOW_DAYS,
    checked: 0,
    onCacheFiles: 0,
    onCacheBytes: 0,
    items: [],
  };
  if (mappings.length === 0) return base;
  const now = options.now ?? new Date();
  const since = new Date(now.getTime() - WINDOW_DAYS * 86_400_000).toISOString();
  const visible = options.adult
    ? sql<boolean>`fa.missing_since is null`
    : sql<boolean>`fa.missing_since is null and not exists (select 1 from adult_scenes hs where hs.file_asset_id = fa.id)`;
  const files = await db
    .selectFrom("file_assets as fa")
    .select(["fa.id", "fa.path", "fa.size_bytes", "fa.discovered_at"])
    .where(visible)
    .where("fa.discovered_at", ">=", since)
    .orderBy("fa.discovered_at", "desc")
    .limit(MAX_FILES)
    .execute();
  for (const file of files) {
    const cachePath = cachePathFor(file.path, mappings);
    if (!cachePath) continue;
    base.checked++;
    const onCache = await exists(cachePath);
    const sizeBytes = Number(file.size_bytes) || 0;
    if (onCache) {
      base.onCacheFiles++;
      base.onCacheBytes += sizeBytes;
    }
    if (!onCache || base.items.length >= 100) continue;
    const owner = await ownerOfFileAsset(db, file.id);
    const title = owner
      ? owner.kind === "movie"
        ? (await db.selectFrom("movies").select("title").where("identity_id", "=", owner.id).executeTakeFirst())?.title ?? null
        : (await db.selectFrom("series").select("title").where("identity_id", "=", owner.id).executeTakeFirst())?.title ?? null
      : null;
    base.items.push({ fileId: file.id, title: title ?? path.posix.basename(norm(file.path)), owner, sizeBytes, discoveredAt: file.discovered_at, onCache });
  }
  return base;
}
