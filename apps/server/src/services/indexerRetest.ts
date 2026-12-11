import type { Db, IndexersTable } from "@mediarr/database";
import { STATIC_INDEXER_CAPABILITIES, type Observatory } from "@mediarr/indexers";
import { sanitizeForEgress } from "@mediarr/networking";

/**
 * FE071 — the `indexers.retest` job. An indexer paused by a failure streak is retested with a
 * connection test (capabilities read, the same evidence as the manual Test button) once its
 * cool-off window ends; failing retests back off further (see `indexerPause`). For providers with
 * static capabilities, their next real search supplies evidence.
 */
export async function retestPausedIndexers(deps: {
  db: Db;
  observatory: Observatory;
  fetchCapabilities: (row: IndexersTable) => Promise<unknown>;
  now?: () => number;
  signal?: AbortSignal;
}): Promise<{ retested: { indexerId: string; ok: boolean }[] }> {
  const now = deps.now ?? (() => Date.now());
  const rows = await deps.db
    .selectFrom("indexers")
    .selectAll()
    .where("enabled", "=", 1)
    .where("protocol", "not in", STATIC_INDEXER_CAPABILITIES)
    .orderBy("name")
    .execute();
  const summary = await deps.observatory.summarize(rows.map((row) => row.id));
  const retested: { indexerId: string; ok: boolean }[] = [];
  for (const row of rows) {
    if (deps.signal?.aborted) break;
    const due = summary.get(row.id)?.pause?.retestDueAt;
    if (!due || Date.parse(due) > now()) continue;
    const started = performance.now();
    try {
      await deps.fetchCapabilities(row);
      await deps.observatory.recordTest(row.id, { ok: true, durationMs: performance.now() - started });
      retested.push({ indexerId: row.id, ok: true });
    } catch (error) {
      const statusCode = (error as { statusCode?: number } | null)?.statusCode;
      await deps.observatory.recordTest(row.id, {
        ok: false,
        durationMs: performance.now() - started,
        ...(statusCode ? { statusCode } : {}),
        error: sanitizeForEgress(error instanceof Error ? error.message : String(error)).value,
      });
      retested.push({ indexerId: row.id, ok: false });
    }
  }
  return { retested };
}
