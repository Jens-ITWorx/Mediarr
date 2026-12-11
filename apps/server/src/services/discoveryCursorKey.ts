import { createHash, randomBytes } from "node:crypto";
import type { SecretBox } from "@mediarr/config";
import { nowIso, type Db } from "@mediarr/database";
import { openColumn, sealColumn } from "./secret-fields.js";

/**
 * Persisted HMAC key for Workbench discovery cursors (S9 follow-up). Cursors are checkpointed in
 * durable job results (`library.scan-existing` continuation) and held by the Workbench client, so
 * the key must survive a restart: one random secret is created once in `app_settings`, sealed with
 * the secret box when a master key is configured, and every discovery call derives its key from it.
 */
export const DISCOVERY_CURSOR_SECRET_KEY = "workbench.discovery_cursor_secret";

const secretBoxes = new WeakMap<Db, SecretBox | undefined>();
const cache = new WeakMap<Db, Promise<Buffer>>();

/** Record the secret box used to seal the cursor secret for `db` (createRuntime does this once). */
export function registerDiscoveryCursorSecretBox(db: Db, secretBox: SecretBox | undefined): void {
  secretBoxes.set(db, secretBox);
}

const derive = (secret: string): Buffer =>
  createHash("sha256").update("mediarr.workbench.discovery-cursor.v1\0").update(secret).digest();

async function readSecret(db: Db, box: SecretBox | undefined): Promise<string | null> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", DISCOVERY_CURSOR_SECRET_KEY)
    .executeTakeFirst();
  if (!row) return null;
  try {
    const opened = openColumn(row.value, box);
    return opened && opened.length >= 32 ? opened : null;
  } catch {
    return null; // unreadable (master key changed): replaced below, outstanding cursors expire
  }
}

async function loadKey(db: Db): Promise<Buffer> {
  const box = secretBoxes.get(db);
  const existing = await readSecret(db, box);
  if (existing) return derive(existing);
  const fresh = randomBytes(32).toString("base64url");
  const sealed = sealColumn(fresh, box) ?? fresh;
  const hadRow = await db
    .selectFrom("app_settings")
    .select("key")
    .where("key", "=", DISCOVERY_CURSOR_SECRET_KEY)
    .executeTakeFirst();
  if (hadRow) {
    // the stored secret could not be opened: replace it (only cursors are affected)
    await db
      .updateTable("app_settings")
      .set({ value: sealed, updated_at: nowIso() })
      .where("key", "=", DISCOVERY_CURSOR_SECRET_KEY)
      .execute();
  } else {
    // create once; a concurrent creator wins and both converge on the stored row
    await db
      .insertInto("app_settings")
      .values({ key: DISCOVERY_CURSOR_SECRET_KEY, value: sealed, updated_at: nowIso() })
      .onConflict((conflict) => conflict.column("key").doNothing())
      .execute();
  }
  return derive((await readSecret(db, box)) ?? fresh);
}

/** The persisted discovery cursor key for `db` (memoized; a failed load is retried next call). */
export function discoveryCursorKey(db: Db): Promise<Buffer> {
  let pending = cache.get(db);
  if (!pending) {
    pending = loadKey(db);
    cache.set(db, pending);
    pending.catch(() => cache.delete(db));
  }
  return pending;
}

/** Test seam: forget the memoized key, as a process restart would. */
export function forgetDiscoveryCursorKey(db: Db): void {
  cache.delete(db);
}
