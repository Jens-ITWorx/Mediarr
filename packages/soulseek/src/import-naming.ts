import { z } from "zod";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { DEFAULT_TEMPLATES, NamingEngine } from "@mediarr/naming";
import { readMusicImportEditionName } from "./edition-naming.js";

const keys = ["artistFolder", "albumFolder", "trackFile", "multiDiscTrackFile"] as const;
export type MusicImportTemplates = Record<(typeof keys)[number], string>;
export class MusicImportNamingError extends Error {}
const template = z
  .string()
  .min(1)
  .max(1000)
  .refine(
    (value) =>
      !!value.trim() &&
      !/[\u0000-\u001f\u007f-\u009f]/.test(value) &&
      NamingEngine.validate(value, "music").valid
  );

/** A single bounded statement also works in deliberately READ COMMITTED writer frames. */
export async function readMusicImportTemplates(db: Db): Promise<MusicImportTemplates> {
  const bytes = isPostgresDb(db) ? sql`octet_length(value)` : sql`length(cast(value as blob))`;
  const rows = await db
    .selectFrom("app_settings")
    .select([
      "key",
      sql<string | null>`case when ${bytes} <= 4000 then value else null end`.as("value"),
    ])
    .where(
      "key",
      "in",
      keys.map((key) => `naming.${key}`)
    )
    .limit(keys.length + 1)
    .execute();
  const result: MusicImportTemplates = {
    artistFolder: DEFAULT_TEMPLATES.artistFolder,
    albumFolder: DEFAULT_TEMPLATES.albumFolder,
    trackFile: DEFAULT_TEMPLATES.trackFile,
    multiDiscTrackFile: DEFAULT_TEMPLATES.multiDiscTrackFile,
  };
  if (rows.length > keys.length) throw new MusicImportNamingError("Music naming requires review");
  for (const key of keys) {
    const matches = rows.filter((row) => row.key === `naming.${key}`);
    if (matches.length > 1) throw new MusicImportNamingError("Music naming requires review");
    if (matches.length === 0) continue;
    const parsed = template.safeParse(matches[0]!.value);
    if (!parsed.success)
      throw new MusicImportNamingError("Stored Music naming template requires review");
    result[key] = parsed.data;
  }
  return result;
}
export async function assertMusicImportTemplates(db: Db, expected: MusicImportTemplates) {
  const current = await readMusicImportTemplates(db);
  if (keys.some((key) => current[key] !== expected[key]))
    throw new MusicImportNamingError("Music naming changed; review the transfer");
}
export async function readMusicImportNaming(
  db: Db,
  scope: { albumIdentityId: string; editionId: string },
  assertBinding: (snapshot: Db) => Promise<void>
): Promise<{ editionName: string | null; templates: MusicImportTemplates }> {
  const read = async (trx: Db) => ({
    editionName: await readMusicImportEditionName(trx, scope, assertBinding),
    templates: await readMusicImportTemplates(trx),
  });
  if (db.isTransaction) return read(db);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(read);
}
