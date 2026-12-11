import { nowIso, type Db } from "@mediarr/database";

/**
 * Per-extension disable (master TODO 319). Only extensions whose runtime path actually checks this
 * switch can be disabled; each entry says what stops. Core seams (indexers, monitoring, download
 * executors, post-processing) are not switchable because turning them off would strand jobs.
 */
export const DISABLEABLE_EXTENSIONS: Record<string, string> = {
  "mediarr.notifications": "Notifications are not delivered (they are dropped, not queued).",
  "mediarr.media-servers": "Media servers are not asked to refresh after imports.",
  "mediarr.lists.url": "Import lists (URL and CSV) are not synced.",
  "mediarr.subtitles": "The automatic subtitle sweep does not run.",
};

const KEY = "extensions.disabled";

export async function disabledExtensions(db: Db): Promise<Set<string>> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", KEY)
    .executeTakeFirst();
  try {
    const value = JSON.parse(row?.value ?? "[]") as unknown;
    return new Set(
      Array.isArray(value)
        ? value.filter((id): id is string => typeof id === "string" && id in DISABLEABLE_EXTENSIONS)
        : []
    );
  } catch {
    return new Set();
  }
}

export async function isExtensionEnabled(db: Db, id: string): Promise<boolean> {
  return !(await disabledExtensions(db)).has(id);
}

export async function setExtensionEnabled(db: Db, id: string, enabled: boolean): Promise<void> {
  if (!(id in DISABLEABLE_EXTENSIONS)) throw new Error(`extension "${id}" cannot be disabled`);
  // read-modify-write in one transaction so two concurrent toggles cannot lose an update
  await db.transaction().execute(async (trx) => {
    const at = nowIso();
    // touch the row first: on PostgreSQL this takes the row lock; SQLite transactions serialize
    await trx
      .insertInto("app_settings")
      .values({ key: KEY, value: "[]", updated_at: at })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ updated_at: at }))
      .execute();
    const disabled = await disabledExtensions(trx);
    if (enabled) disabled.delete(id);
    else disabled.add(id);
    await trx
      .updateTable("app_settings")
      .set({ value: JSON.stringify([...disabled].sort()), updated_at: at })
      .where("key", "=", KEY)
      .execute();
  });
}
