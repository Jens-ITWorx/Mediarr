import { nowIso, type Db } from "@mediarr/database";
import type { BuildInfo } from "./build-info.js";

/**
 * ST112 (owner decision 2026-11-11): Mediarr remembers which revisions it ran, newest first, so the
 * update center can name the previous one and the pre-migration backup made when the current one
 * started. It records; it never deploys or rolls back anything itself.
 */
export const REVISION_HISTORY_KEY = "runtime.revisionHistory";
const MAX_ENTRIES = 10;

export interface RevisionEntry {
  revision: string;
  version: string | null;
  firstSeenAt: string;
  /** the backup made just before this revision migrated the database, when it did */
  preMigrationBackup: string | null;
}

export async function readRevisionHistory(db: Db): Promise<RevisionEntry[]> {
  const row = await db.selectFrom("app_settings").select("value").where("key", "=", REVISION_HISTORY_KEY).executeTakeFirst();
  if (!row) return [];
  try {
    const parsed = JSON.parse(row.value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter(
          (entry): entry is RevisionEntry =>
            Boolean(entry) && typeof (entry as RevisionEntry).revision === "string" && typeof (entry as RevisionEntry).firstSeenAt === "string"
        )
      : [];
  } catch {
    return [];
  }
}

/** Called once at start. A new revision goes on top; the same revision again changes nothing. */
export async function recordRunningRevision(
  db: Db,
  build: Pick<BuildInfo, "revision" | "version">,
  preMigrationBackup: string | null,
  now: string = nowIso()
): Promise<RevisionEntry[]> {
  const history = await readRevisionHistory(db);
  if (build.revision === "unknown" || history[0]?.revision === build.revision) return history;
  const next = [
    { revision: build.revision, version: build.version, firstSeenAt: now, preMigrationBackup },
    ...history,
  ].slice(0, MAX_ENTRIES);
  const value = JSON.stringify(next);
  await db
    .insertInto("app_settings")
    .values({ key: REVISION_HISTORY_KEY, value, updated_at: now })
    .onConflict((conflict) => conflict.column("key").doUpdateSet({ value, updated_at: now }))
    .execute();
  return next;
}
