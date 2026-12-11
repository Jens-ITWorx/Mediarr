import { sql, type Db } from "@mediarr/database";
import { IMPORT_PATH_BLOCKED_PREFIX } from "@mediarr/acquisition";
import { hideAdultRef } from "./adultScope.js";

/**
 * FE078 — imports that stopped because the client's output folder did not map into a local
 * download root. After the operator fixes a path mapping (or a folder permission) Mediarr re-checks
 * each blocked grab's reported folder with the SAME resolver the import uses, and offers to retry
 * the reachable ones in one go. A retry is an ordinary `import.grab` job: the existing guarded
 * import path (mutation guard, journal, ownership) decides everything; nothing is moved here.
 */
export const PATH_BLOCKED_REASON =
  "import_failure: client output path is not mapped into a registered local download root";
export const PATH_BLOCKED_WINDOW_DAYS = 30;
export const PATH_BLOCKED_LIMIT = 50;

export interface PathBlockedImport {
  grabId: string;
  releaseTitle: string;
  failedAt: string;
  /** the client-reported folder now resolves into a registered local download root */
  reachable: boolean;
}

export type ResolveOutput = (clientId: string, reportedPath: string) => Promise<unknown>;

/** Blocked imports of one client, newest first, each re-checked against the current mappings. */
export async function pathBlockedImports(
  db: Db,
  resolve: ResolveOutput,
  options: { clientId: string; hidePrivate: boolean; now?: Date; limit?: number }
): Promise<{ total: number; reachable: number; items: PathBlockedImport[] }> {
  const since = new Date(
    (options.now ?? new Date()).getTime() - PATH_BLOCKED_WINDOW_DAYS * 86_400_000
  ).toISOString();
  let query = db
    .selectFrom("grabs")
    .select(["id", "release_title", "output_path", "grabbed_at", "completed_at", "failure_reason"])
    .where("download_client_id", "=", options.clientId)
    .where((eb) => eb.or([
      eb.and([eb("status", "=", "failed"), eb("failure_reason", "=", PATH_BLOCKED_REASON)]),
      eb.and([eb("status", "in", ["completed", "failed"]), eb("failure_reason", "like", `${IMPORT_PATH_BLOCKED_PREFIX}%`)]),
    ]))
    .where("output_path", "is not", null)
    .where(sql<boolean>`coalesce(completed_at, grabbed_at) >= ${since}`);
  if (options.hidePrivate) query = query.where(hideAdultRef("grabs.resource_ref"));
  const rows = await query
    .orderBy("grabbed_at", "desc")
    .limit(options.limit ?? PATH_BLOCKED_LIMIT)
    .execute();
  const items: PathBlockedImport[] = [];
  for (const row of rows) {
    const mapped = await resolve(options.clientId, row.output_path!).catch(() => null);
    items.push({
      grabId: row.id,
      releaseTitle: row.release_title,
      failedAt: /: (\d{4}-\d\d-\d\dT[^ ]+)$/.exec(row.failure_reason ?? "")?.[1] ?? row.completed_at ?? row.grabbed_at,
      reachable: mapped !== null && mapped !== undefined,
    });
  }
  return { total: items.length, reachable: items.filter((item) => item.reachable).length, items };
}

/** Queue an import retry for every blocked grab of the client whose folder is reachable now. */
export async function retryPathBlockedImports(
  db: Db,
  resolve: ResolveOutput,
  enqueue: (grabId: string, idempotencyKey: string) => Promise<unknown>,
  options: { clientId: string; hidePrivate: boolean; now?: Date }
): Promise<{ queued: string[]; stillBlocked: number }> {
  const blocked = await pathBlockedImports(db, resolve, options);
  const queued: string[] = [];
  for (const item of blocked.items) {
    if (!item.reachable) continue;
    // one retry per failure: a later failure (new failedAt) can be retried again
    await enqueue(item.grabId, `import-path-retry:${item.grabId}:${item.failedAt}`);
    queued.push(item.grabId);
  }
  return { queued, stillBlocked: blocked.total - queued.length };
}
