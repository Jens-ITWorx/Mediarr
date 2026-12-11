import { nowIso, sql, type Db } from "@mediarr/database";

/**
 * ST063 — what happens when a title leaves an import list. The sync engine already records
 * membership (`list_items.last_seen_at` / `absent_since`); this applies the list's own choice to
 * each title that newly left it, exactly once:
 *
 * - `nothing`  (default): the title stays as it is; the removal is only recorded.
 * - `unmonitor`: monitoring stops for the library title — never a deletion, and never while another
 *   list still holds the same title.
 * - `review`: the title is flagged for the operator; nothing changes in the library.
 *
 * There is no delete option by design. Every outcome is written back on the snapshot row, so a
 * re-sync never applies a choice twice and a title that returns to the list starts clean again.
 */

export const LIST_REMOVAL_CHOICES = ["nothing", "unmonitor", "review"] as const;
export type ListRemovalChoice = (typeof LIST_REMOVAL_CHOICES)[number];

export type ListRemovalOutcome =
  | "kept"
  | "unmonitored"
  | "already_unmonitored"
  | "flagged"
  | "on_other_list"
  | "not_in_library";

export interface ListRemovalItem {
  externalKey: string;
  title: string;
  year: number | null;
  identityId: string | null;
  outcome: ListRemovalOutcome;
}

export interface ListRemovalResult {
  sourceId: string;
  choice: ListRemovalChoice;
  items: ListRemovalItem[];
  unmonitored: ListRemovalItem[];
  flagged: ListRemovalItem[];
}

export function parseListRemovalChoice(value: unknown): ListRemovalChoice {
  return LIST_REMOVAL_CHOICES.includes(value as ListRemovalChoice)
    ? (value as ListRemovalChoice)
    : "nothing";
}

const LIBRARY_TABLE = { movie: "movies", series: "series", book: "works" } as const;

export async function applyListRemovals(db: Db, sourceId: string): Promise<ListRemovalResult> {
  if (!db.isTransaction)
    return db.transaction().execute((trx) => applyListRemovals(trx, sourceId));
  // the same source row lock the sync and materialization writers take
  await db
    .updateTable("list_sources")
    .set({ name: sql.ref("name") })
    .where("id", "=", sourceId)
    .execute();
  const source = await db
    .selectFrom("list_sources")
    .select(["id", "domain", "on_removal"])
    .where("id", "=", sourceId)
    .executeTakeFirstOrThrow();
  const choice = parseListRemovalChoice(source.on_removal);
  const pending = await db
    .selectFrom("list_items")
    .select(["id", "external_key", "title", "year", "resolved_identity_id"])
    .where("source_id", "=", sourceId)
    .where("absent_since", "is not", null)
    .where("removal_applied_at", "is", null)
    .orderBy("title")
    .execute();
  const table = LIBRARY_TABLE[source.domain as keyof typeof LIBRARY_TABLE] ?? null;
  const now = nowIso();
  const items: ListRemovalItem[] = [];
  for (const row of pending) {
    let outcome: ListRemovalOutcome;
    const identityId = row.resolved_identity_id;
    if (choice === "nothing") outcome = "kept";
    else if (!identityId || !table) outcome = "not_in_library";
    else if (
      await db
        .selectFrom("list_items")
        .select("id")
        .where("resolved_identity_id", "=", identityId)
        .where("source_id", "!=", sourceId)
        .where("absent_since", "is", null)
        .executeTakeFirst()
    )
      outcome = "on_other_list";
    else {
      const current = await db
        .selectFrom(table)
        .select("monitored")
        .where("identity_id", "=", identityId)
        .executeTakeFirst();
      if (!current) outcome = "not_in_library";
      else if (choice === "review") outcome = "flagged";
      else if (Number(current.monitored) !== 1) outcome = "already_unmonitored";
      else {
        await db
          .updateTable(table)
          .set({ monitored: 0 })
          .where("identity_id", "=", identityId)
          .execute();
        outcome = "unmonitored";
      }
    }
    await db
      .updateTable("list_items")
      .set({ removal_outcome: outcome, removal_applied_at: now })
      .where("id", "=", row.id)
      .execute();
    items.push({
      externalKey: row.external_key,
      title: row.title,
      year: row.year,
      identityId,
      outcome,
    });
  }
  return {
    sourceId,
    choice,
    items,
    unmonitored: items.filter((item) => item.outcome === "unmonitored"),
    flagged: items.filter((item) => item.outcome === "flagged"),
  };
}

/** Titles that left the list, newest first, with the choice applied to each (bounded). */
export async function listRemovedItems(db: Db, sourceId: string, limit = 100) {
  const rows = await db
    .selectFrom("list_items")
    .select(["external_key", "title", "year", "absent_since", "removal_outcome", "removal_applied_at"])
    .where("source_id", "=", sourceId)
    .where("absent_since", "is not", null)
    .orderBy("absent_since", "desc")
    .orderBy("title")
    .limit(limit)
    .execute();
  return rows.map((row) => ({
    externalKey: row.external_key,
    title: row.title,
    year: row.year,
    absentSince: row.absent_since,
    outcome: (row.removal_outcome ?? null) as ListRemovalOutcome | null,
    appliedAt: row.removal_applied_at ?? null,
  }));
}
