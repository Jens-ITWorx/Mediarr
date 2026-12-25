import { isPostgresDb, sql, type Db } from "@mediarr/database";

/**
 * The first page of a video library list carries a summary (one count per state filter and the
 * filtered size) that walks every episode of every series: about 1.3 s for 440 series and 45,000
 * episodes, paid again on every revisit, filter change back and refresh.
 *
 * The summary is reused only while nothing was written over the SQLite connection that computed it.
 * `total_changes()` counts every row any statement on that connection inserted, updated or deleted,
 * so an edit through the API, an import or scan job, or a test fixture invalidates the entry at once;
 * the short TTL only bounds how long an entry may live in an idle library. PostgreSQL has no
 * per-connection equivalent, so it is never cached there.
 */
const TTL_MS = 30_000;
const MAX_ENTRIES = 32;
type Entry = { expires: number; changes: number; value: unknown };
const caches = new WeakMap<object, Map<string, Entry>>();

export async function cachedListSummary<T>(
  owner: object,
  db: Db,
  key: string,
  compute: () => Promise<T>,
  now = Date.now()
): Promise<T> {
  if (isPostgresDb(db)) return compute();
  const changes = await totalChanges(db);
  let cache = caches.get(owner);
  if (!cache) caches.set(owner, (cache = new Map()));
  const hit = cache.get(key);
  if (hit && hit.expires > now && hit.changes === changes) return hit.value as T;
  const value = await compute();
  cache.delete(key);
  if (cache.size >= MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  // Tag the entry with the count from before computing: a write that raced the computation makes
  // the next read miss instead of serving a summary that may predate it.
  cache.set(key, { expires: now + TTL_MS, changes, value });
  return value;
}

async function totalChanges(db: Db): Promise<number> {
  const row = (await sql<{ n: number | bigint }>`select total_changes() as n`.execute(db)).rows[0];
  return Number(row?.n ?? 0);
}
