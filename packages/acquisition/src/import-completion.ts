import { nowIso, type Db } from "@mediarr/database";
import { recordVideoReleaseClaims } from "./video-release-claims.js";

/** Persist the exact completed targets alongside the grab transition. Some domains (comics)
 * have no aggregate import plan; a later worker must still recover the original handoff after a crash.
 * This receipt is provenance for planning only, never authority to write or publish a path.
 */
export async function recordGrabImportCompletion(
  db: Db, grabId: string, planId: string | null, files: readonly string[],
  assertActive?: (transaction?: Db) => Promise<void>
): Promise<void> {
  const write = async (trx: Db) => {
    await assertActive?.(trx);
    const changed = await trx.updateTable("grabs").set({ status: "imported", completed_at: nowIso(), import_plan_id: planId, failure_reason: null })
      .where("id", "=", grabId).where("status", "<>", "abandoned").executeTakeFirst();
    if (Number(changed.numUpdatedRows) !== 1) throw new Error("Import completion source is no longer active");
    await recordPostImportSource(trx, grabId, planId, files);
    await recordVideoReleaseClaims(trx, grabId, planId, files);
    await assertActive?.(trx);
  };
  if (db.isTransaction) await write(db);
  else await db.transaction().execute(write);
}

export async function recordPostImportSource(trx: Db, grabId: string, planId: string | null, files: readonly string[]): Promise<void> {
  if (!trx.isTransaction) throw new Error("Import source receipt must share its completion transaction");
  const value = JSON.stringify({ version: 1, planId, files: [...new Set(files)].sort() });
  if (files.length > 4096 || Buffer.byteLength(value) > 1_048_576)
    throw new Error("Import completion receipt exceeds its bounded recovery budget");
  const key = `post-import.source:${grabId}`;
  const previous = await trx.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirst();
  if (previous) {
    if (previous.value !== value) throw new Error("Import completion conflicts with its retained source receipt");
    return;
  }
  await trx.insertInto("app_settings").values({ key, value, updated_at: nowIso() })
    .execute();
}
