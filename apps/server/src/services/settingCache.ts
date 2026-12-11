import type { Db } from "@mediarr/database";

/**
 * D15 — a tiny per-process TTL cache for app_settings values read on EVERY request (MFA policy,
 * adult-domain visibility). One indexed read per request is cheap but it is pure overhead on a hot
 * path. In-process writers invalidate the key after their write has committed
 * (`invalidateCachedSetting`); a write from another process or straight to the database is seen
 * within the `SETTING_CACHE_TTL_MS` (3 s) window.
 *
 * Deliberately NOT used for safety gates: the deny-all/Observe mode check, job-side adult checks
 * and `freshPrivacyScope` always read the database, so a stale cache can never allow an effect.
 *
 * Keyed per Db instance (WeakMap) so parallel test databases never see each other's values, and
 * bypassed inside transactions (a transaction must read its own snapshot).
 */
export const SETTING_CACHE_TTL_MS = 3_000;

interface Entry {
  value: string | null;
  expiresAt: number;
  version: number;
}

const caches = new WeakMap<object, Map<string, Entry>>();
/** Bumped by every invalidation; an entry from an older version is a miss on every Db. */
const versions = new Map<string, number>();

export async function cachedSetting(
  db: Db,
  key: string,
  now: () => number = Date.now
): Promise<string | null> {
  if (db.isTransaction) return readSetting(db, key);
  let cache = caches.get(db);
  if (!cache) {
    cache = new Map();
    caches.set(db, cache);
  }
  const version = versions.get(key) ?? 0;
  const hit = cache.get(key);
  const at = now();
  if (hit && hit.version === version && hit.expiresAt > at) return hit.value;
  const value = await readSetting(db, key);
  cache.set(key, { value, expiresAt: at + SETTING_CACHE_TTL_MS, version });
  return value;
}

/** Drops `key` for every Db in this process; writers call it after writing a new value. */
export function invalidateCachedSetting(key: string): void {
  versions.set(key, (versions.get(key) ?? 0) + 1);
}

async function readSetting(db: Db, key: string): Promise<string | null> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", key)
    .executeTakeFirst();
  return row?.value ?? null;
}
