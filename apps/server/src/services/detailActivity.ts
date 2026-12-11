import type { Db } from "@mediarr/database";
import type { DetailActivity } from "@mediarr/contracts";

/**
 * Audit W11 — "is anything in flight for this item?" for detail pages that used to poll at a fixed
 * fast interval forever. The answer is a cheap, read-only probe over the durable ledgers:
 *
 * - jobs that are running, or queued and due now (a job scheduled for later — a re-hunt in three
 *   days — is not work in flight and must not keep a page polling fast);
 * - grabs the download client is still moving or that await import.
 *
 * Both reads are index-backed (`jobs_claim_idx` on status, `grabs_resource_status_idx`) and stop at
 * the first row per ledger via `count` over a bounded ref list. `reconciliation_required` and
 * terminal grab states are deliberately excluded: nothing changes on its own there, so fast
 * polling would only burn requests.
 */
export const ACTIVE_GRAB_STATES = [
  "pending",
  "dispatching",
  "dispatch_unknown",
  "sent",
  "downloading",
  "completed",
] as const;

/** Refs per IN list; larger sets are probed in chunks (SQLite's bound-variable limit). */
const CHUNK = 400;

export const IDLE_DETAIL_ACTIVITY: DetailActivity = { active: false, jobs: 0, downloads: 0 };

export async function detailActivity(
  db: Db,
  resourceRefs: readonly string[],
  options: { now?: Date; prefixJoin?: PrefixJoin } = {}
): Promise<DetailActivity> {
  const refs = [...new Set(resourceRefs.filter((ref) => ref.length > 0))];
  const nowIso = (options.now ?? new Date()).toISOString();
  let jobs = 0;
  let downloads = 0;
  for (let start = 0; start < refs.length; start += CHUNK) {
    const chunk = refs.slice(start, start + CHUNK);
    const jobRow = await db
      .selectFrom("jobs")
      .select((eb) => eb.fn.countAll<number | string>().as("n"))
      .where("resource_ref", "in", chunk)
      .where((eb) =>
        eb.or([
          eb("status", "=", "running"),
          eb.and([eb("status", "=", "queued"), eb("run_at", "<=", nowIso)]),
        ])
      )
      .executeTakeFirst();
    jobs += Number(jobRow?.n ?? 0);
    const grabRow = await db
      .selectFrom("grabs")
      .select((eb) => eb.fn.countAll<number | string>().as("n"))
      .where("resource_ref", "in", chunk)
      .where("status", "in", [...ACTIVE_GRAB_STATES])
      .executeTakeFirst();
    downloads += Number(grabRow?.n ?? 0);
  }
  if (options.prefixJoin) jobs += await prefixJoinedJobs(db, options.prefixJoin, nowIso);
  return { active: jobs + downloads > 0, jobs, downloads };
}

/**
 * Child refs that are too many to list (every episode of a podcast show): count due/running jobs
 * whose ref is `<prefix><child id>` for a child row of the given parent. The scan starts from the
 * small set of live jobs and probes the child table by primary key.
 */
export interface PrefixJoin {
  prefix: string;
  table: "podcast_episodes";
  childIdColumn: "identity_id";
  parentColumn: "show_identity_id";
  parentId: string;
}

async function prefixJoinedJobs(db: Db, join: PrefixJoin, nowIso: string): Promise<number> {
  const live = await db
    .selectFrom("jobs")
    .select("resource_ref")
    .where("resource_ref", "like", `${join.prefix}%`)
    .where((eb) =>
      eb.or([
        eb("status", "=", "running"),
        eb.and([eb("status", "=", "queued"), eb("run_at", "<=", nowIso)]),
      ])
    )
    .execute();
  const childIds = [
    ...new Set(
      live
        .map((row) => row.resource_ref?.slice(join.prefix.length) ?? "")
        .filter((id) => id.length > 0)
    ),
  ];
  if (childIds.length === 0) return 0;
  let owned = new Set<string>();
  for (let start = 0; start < childIds.length; start += CHUNK) {
    const rows = await db
      .selectFrom(join.table)
      .select(join.childIdColumn)
      .where(join.childIdColumn, "in", childIds.slice(start, start + CHUNK))
      .where(join.parentColumn, "=", join.parentId)
      .execute();
    owned = new Set([...owned, ...rows.map((row) => String(row[join.childIdColumn]))]);
  }
  return live.filter((row) => owned.has(row.resource_ref?.slice(join.prefix.length) ?? "")).length;
}
