import { randomUUID } from "node:crypto";
import { sql, type Db } from "@mediarr/database";

/** A caller-supplied visibility predicate (e.g. the server's adult privacy scope). */
export type BlocklistPredicate = ReturnType<typeof sql<boolean>>;

/** OP088: a manual row blocks while it is not removed and its expiry (if any) lies in the future. */
function manualActive(now: string): BlocklistPredicate {
  return sql<boolean>`(release_blocklist.expires_at is null or release_blocklist.expires_at > ${now})`;
}

/**
 * Audit A3 — only a failure that says something about the RELEASE CONTENT blocks it: the client
 * reported the download failed or proved it rejected this release's payload, it stalled, or its
 * payload failed to import. Intent/reconciliation outcomes (`intent_unconfirmed`,
 * `proven_absent_by_external_id`, `client_job_missing`, a dispatch suppressed by the runtime mode)
 * say nothing about the release and never block it. A legacy failed row without a recorded reason
 * keeps blocking (unknown is treated conservatively, as before).
 */
export const CONTENT_FAILURE_REASONS = [
  "client_reported_failure",
  "client_rejected",
  "stalled",
  "import_failure",
] as const;

function contentFailure(column: string): BlocklistPredicate {
  const ref = sql.ref(column);
  return sql<boolean>`(${ref} is null or ${sql.join(
    CONTENT_FAILURE_REASONS.flatMap((reason) => [
      sql`${ref} = ${reason}`,
      sql`${ref} like ${`${reason}:%`}`,
    ]),
    sql` or `
  )})`;
}

/**
 * Release blocklist (ledger #269, Radarr/Sonarr "Blocklist"). A release title is blocked for one
 * resource when
 * - a grab of that title for that resource FAILED and the operator has not cleared that exact grab, or
 * - an operator added a manual entry that has not been removed.
 *
 * Failed grabs stay the source of truth and are never rewritten. Clearing a failed-grab entry
 * clears every failed grab of the same release title for the same resource at that moment (one
 * `failed_grab` row per grab id), because the title is what blocks; a later failure of that title
 * (a new grab) blocks again. Every automatic search, RSS match and interactive search shares this
 * one rule.
 */
export interface BlocklistEntry {
  /** `grab:<grabId>` for a failed grab, `manual:<rowId>` for an operator entry. */
  id: string;
  source: "failed_grab" | "manual";
  resourceRef: string;
  releaseTitle: string;
  grabId: string | null;
  indexerId: string | null;
  reason: string | null;
  createdAt: string;
  createdBy: string | null;
  /** OP088: when a temporary block stops blocking; null = until removed. */
  expiresAt: string | null;
}

export async function blockedReleaseTitles(db: Db, resourceRef: string): Promise<Set<string>> {
  const [failed, manual] = await Promise.all([
    db
      .selectFrom("grabs")
      .select("release_title")
      .where("resource_ref", "=", resourceRef)
      .where("status", "=", "failed")
      .where(contentFailure("grabs.failure_reason"))
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("release_blocklist as cleared")
              .select("cleared.id")
              .where("cleared.source", "=", "failed_grab")
              .whereRef("cleared.grab_id", "=", "grabs.id")
          )
        )
      )
      .execute(),
    db
      .selectFrom("release_blocklist")
      .select("release_title")
      .where("source", "=", "manual")
      .where("resource_ref", "=", resourceRef)
      .where("removed_at", "is", null)
      .where(manualActive(new Date().toISOString()))
      .execute(),
  ]);
  return new Set([...failed, ...manual].map((row) => row.release_title));
}

export async function excludeBlocklisted<T extends { title: string }>(
  db: Db,
  groups: T[],
  resourceRef: string
): Promise<T[]> {
  const blocked = await blockedReleaseTitles(db, resourceRef);
  return blocked.size ? groups.filter((g) => !blocked.has(g.title)) : groups;
}

/** Active entries, newest first; bounded by `limit` (max 500) with an offset cursor. */
export async function listBlocklist(
  db: Db,
  input: {
    resourceRef?: string | undefined;
    /** OP087: case-insensitive match on the release title. */
    q?: string | undefined;
    /** OP087: only failed grabs or only operator entries. */
    source?: "failed_grab" | "manual" | undefined;
    /** OP091: only blocks recorded before this instant (e.g. older than a year). */
    before?: string | undefined;
    limit?: number;
    offset?: number;
    /** Extra predicates over `grabs` rows (e.g. privacy scope). */
    grabFilters?: readonly BlocklistPredicate[];
    /** Extra predicates over `release_blocklist` manual rows. */
    manualFilters?: readonly BlocklistPredicate[];
  } = {}
): Promise<{ entries: BlocklistEntry[]; total: number }> {
  const limit = Math.max(1, Math.min(500, input.limit ?? 100));
  const offset = Math.max(0, input.offset ?? 0);
  let failed = db
    .selectFrom("grabs")
    .select([
      "grabs.id",
      "grabs.resource_ref",
      "grabs.release_title",
      "grabs.indexer_id",
      "grabs.failure_reason",
      "grabs.grabbed_at",
    ])
    .where("grabs.status", "=", "failed")
    .where(contentFailure("grabs.failure_reason"))
    .where("grabs.resource_ref", "is not", null)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("release_blocklist as cleared")
            .select("cleared.id")
            .where("cleared.source", "=", "failed_grab")
            .whereRef("cleared.grab_id", "=", "grabs.id")
        )
      )
    );
  let manual = db
    .selectFrom("release_blocklist")
    .selectAll()
    .where("source", "=", "manual")
    .where("removed_at", "is", null)
    .where(manualActive(new Date().toISOString()));
  for (const predicate of input.grabFilters ?? []) failed = failed.where(predicate);
  for (const predicate of input.manualFilters ?? []) manual = manual.where(predicate);
  if (input.resourceRef) {
    failed = failed.where("grabs.resource_ref", "=", input.resourceRef);
    manual = manual.where("resource_ref", "=", input.resourceRef);
  }
  const text = input.q?.trim().toLowerCase();
  if (text) {
    const pattern = `%${text.replace(/[!%_]/g, (value) => `!${value}`)}%`;
    failed = failed.where(sql<boolean>`lower(grabs.release_title) like ${pattern} escape '!'`);
    manual = manual.where(sql<boolean>`lower(release_blocklist.release_title) like ${pattern} escape '!'`);
  }
  if (input.before) {
    failed = failed.where("grabs.grabbed_at", "<", input.before);
    manual = manual.where("release_blocklist.created_at", "<", input.before);
  }
  if (input.source === "manual") failed = failed.where(sql<boolean>`1 = 0`);
  if (input.source === "failed_grab") manual = manual.where(sql<boolean>`1 = 0`);
  // Bounded: at most offset+limit rows of each source are read, then merged by time.
  const window = offset + limit;
  const [failedRows, manualRows, failedCount, manualCount] = await Promise.all([
    failed.orderBy("grabs.grabbed_at", "desc").orderBy("grabs.id").limit(window).execute(),
    manual.orderBy("created_at", "desc").orderBy("id").limit(window).execute(),
    failed
      .clearSelect()
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .executeTakeFirstOrThrow(),
    manual
      .clearSelect()
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .executeTakeFirstOrThrow(),
  ]);
  const entries: BlocklistEntry[] = [
    ...failedRows.map((g) => ({
      id: `grab:${g.id}`,
      source: "failed_grab" as const,
      resourceRef: g.resource_ref!,
      releaseTitle: g.release_title,
      grabId: g.id,
      indexerId: g.indexer_id,
      reason: g.failure_reason,
      createdAt: g.grabbed_at,
      createdBy: null,
      expiresAt: null,
    })),
    ...manualRows.map((m) => ({
      id: `manual:${m.id}`,
      source: "manual" as const,
      resourceRef: m.resource_ref,
      releaseTitle: m.release_title,
      grabId: m.grab_id,
      indexerId: null,
      reason: m.reason,
      createdAt: m.created_at,
      createdBy: m.created_by,
      expiresAt: m.expires_at ?? null,
    })),
  ]
    .sort((a, b) =>
      a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt < b.createdAt ? 1 : -1
    )
    .slice(offset, offset + limit);
  return { entries, total: Number(failedCount.n) + Number(manualCount.n) };
}

export class BlocklistError extends Error {
  constructor(
    readonly code: "not_found" | "invalid",
    message: string
  ) {
    super(message);
  }
}

/** Operator block of one release title for one resource; idempotent for an active entry. */
export async function addBlocklistEntry(
  db: Db,
  input:
    | {
        grabId: string;
        reason?: string | null | undefined;
        actor?: string | null | undefined;
        /** OP088: a temporary block that stops blocking after this many days; absent = always. */
        expiresInDays?: number | undefined;
      }
    | {
        resourceRef: string;
        releaseTitle: string;
        reason?: string | null | undefined;
        actor?: string | null | undefined;
        expiresInDays?: number | undefined;
      }
): Promise<{ id: string; created: boolean }> {
  let target: { resourceRef: string; releaseTitle: string } | null = null;
  try {
    return await insertBlocklistEntry(db, input, (t) => (target = t));
  } catch (error) {
    // A concurrent identical block lost the partial unique index race: report the winner.
    const lost = target as { resourceRef: string; releaseTitle: string } | null;
    if (error instanceof BlocklistError || !lost) throw error;
    const winner = await db
      .selectFrom("release_blocklist")
      .select("id")
      .where("source", "=", "manual")
      .where("resource_ref", "=", lost.resourceRef)
      .where("release_title", "=", lost.releaseTitle)
      .where("removed_at", "is", null)
      .executeTakeFirst();
    if (!winner) throw error;
    return { id: `manual:${winner.id}`, created: false };
  }
}

async function insertBlocklistEntry(
  db: Db,
  input: Parameters<typeof addBlocklistEntry>[1],
  resolved: (target: { resourceRef: string; releaseTitle: string }) => void
): Promise<{ id: string; created: boolean }> {
  const insert = async (trx: Db) => {
    let resourceRef: string;
    let releaseTitle: string;
    let grabId: string | null = null;
    if ("grabId" in input) {
      const grab = await trx
        .selectFrom("grabs")
        .select(["id", "resource_ref", "release_title"])
        .where("id", "=", input.grabId)
        .executeTakeFirst();
      if (!grab) throw new BlocklistError("not_found", "grab not found");
      if (!grab.resource_ref)
        throw new BlocklistError("invalid", "the grab is not bound to a library item");
      resourceRef = grab.resource_ref;
      releaseTitle = grab.release_title;
      grabId = grab.id;
    } else {
      resourceRef = input.resourceRef;
      releaseTitle = input.releaseTitle.trim();
      if (!releaseTitle) throw new BlocklistError("invalid", "release title is required");
    }
    resolved({ resourceRef, releaseTitle });
    const nowIso = new Date().toISOString();
    const existing = await trx
      .selectFrom("release_blocklist")
      .select(["id", "expires_at"])
      .where("source", "=", "manual")
      .where("resource_ref", "=", resourceRef)
      .where("release_title", "=", releaseTitle)
      .where("removed_at", "is", null)
      .executeTakeFirst();
    if (existing && (existing.expires_at == null || existing.expires_at > nowIso))
      return { id: `manual:${existing.id}`, created: false };
    // OP088: an expired temporary block no longer blocks; close it so the new block can take its place
    if (existing)
      await trx
        .updateTable("release_blocklist")
        .set({ removed_at: existing.expires_at ?? nowIso, removed_by: null })
        .where("id", "=", existing.id)
        .execute();
    const days = input.expiresInDays;
    if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 365))
      throw new BlocklistError("invalid", "a temporary block lasts 1 to 365 days");
    const id = randomUUID();
    // The partial unique index (migration 0131) makes a concurrent duplicate fail here;
    // addBlocklistEntry then reports the entry that won.
    await trx
      .insertInto("release_blocklist")
      .values({
        id,
        source: "manual",
        resource_ref: resourceRef,
        release_title: releaseTitle,
        grab_id: grabId,
        reason: input.reason ?? null,
        created_at: new Date().toISOString(),
        created_by: input.actor ?? null,
        removed_at: null,
        removed_by: null,
        expires_at: days === undefined ? null : new Date(Date.parse(nowIso) + days * 86_400_000).toISOString(),
      })
      .execute();
    return { id: `manual:${id}`, created: true };
  };
  return db.isTransaction ? insert(db) : db.transaction().execute(insert);
}

/**
 * Removes one entry so the release may be selected again. A failed-grab entry clears every
 * uncleared failed grab of the same release title for the same resource (grab rows untouched);
 * otherwise the sibling failures would keep the title blocked. Returns false when nothing active
 * matched.
 */
export async function removeBlocklistEntry(
  db: Db,
  entryId: string,
  actor: string | null = null
): Promise<boolean> {
  const [kind, id] = entryId.split(/:(.*)/s, 2) as [string, string | undefined];
  if (!id) throw new BlocklistError("invalid", "unknown blocklist entry id");
  const now = new Date().toISOString();
  return db.transaction().execute(async (trx) => {
    if (kind === "manual") {
      const result = await trx
        .updateTable("release_blocklist")
        .set({ removed_at: now, removed_by: actor })
        .where("id", "=", id)
        .where("source", "=", "manual")
        .where("removed_at", "is", null)
        .executeTakeFirst();
      return Number(result.numUpdatedRows ?? 0) > 0;
    }
    if (kind !== "grab") throw new BlocklistError("invalid", "unknown blocklist entry id");
    const grab = await trx
      .selectFrom("grabs")
      .select(["id", "resource_ref", "release_title", "status"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (!grab || grab.status !== "failed" || !grab.resource_ref) return false;
    const siblings = await trx
      .selectFrom("grabs")
      .select("grabs.id")
      .where("grabs.resource_ref", "=", grab.resource_ref)
      .where("grabs.release_title", "=", grab.release_title)
      .where("grabs.status", "=", "failed")
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("release_blocklist as cleared")
              .select("cleared.id")
              .where("cleared.source", "=", "failed_grab")
              .whereRef("cleared.grab_id", "=", "grabs.id")
          )
        )
      )
      .execute();
    if (!siblings.some((row) => row.id === grab.id)) return false;
    for (const sibling of siblings)
      await trx
        .insertInto("release_blocklist")
        .values({
          id: randomUUID(),
          source: "failed_grab",
          resource_ref: grab.resource_ref,
          release_title: grab.release_title,
          grab_id: sibling.id,
          reason: null,
          created_at: now,
          created_by: actor,
          removed_at: now,
          removed_by: actor,
        })
        .execute();
    return true;
  });
}
