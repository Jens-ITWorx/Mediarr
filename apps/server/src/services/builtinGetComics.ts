import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { nowIso, type Db } from "@mediarr/database";

/**
 * GetComics is Mediarr's own comic source, as it was Mylar's: Mediarr searches it and downloads
 * the files itself, into a folder in its data directory. Nothing has to be set up for that. On the
 * first start with this version Mediarr adds the GetComics indexer and download client once; the
 * marker keeps a later deletion or change by the owner as it is.
 */
export const BUILTIN_GETCOMICS_MARKER = "builtin.getcomics.v1";

export function builtinGetComicsDownloadDir(dataDir: string): string {
  return path.resolve(dataDir, "downloads", "getcomics");
}

export async function ensureBuiltinGetComics(
  db: Db,
  dataDir: string
): Promise<{ indexer: boolean; client: boolean; skipped: boolean }> {
  const marker = await db
    .selectFrom("app_settings")
    .select("key")
    .where("key", "=", BUILTIN_GETCOMICS_MARKER)
    .executeTakeFirst();
  if (marker) return { indexer: false, client: false, skipped: true };
  const downloadDir = builtinGetComicsDownloadDir(dataDir);
  await mkdir(downloadDir, { recursive: true });
  return db.transaction().execute(async (trx) => {
    const now = nowIso();
    const result = { indexer: false, client: false, skipped: false };
    const indexer = await trx
      .selectFrom("indexers")
      .select("id")
      .where("protocol", "=", "getcomics")
      .executeTakeFirst();
    if (!indexer) {
      await trx
        .insertInto("indexers")
        .values({
          id: randomUUID(),
          name: "GetComics",
          protocol: "getcomics",
          enabled: 1,
          priority: 25,
          url: "https://getcomics.org",
          api_key: null,
          categories: JSON.stringify([7030]),
          disabled_domains: JSON.stringify([]),
          definition_id: null,
          settings: "{}",
          request_delay_ms: 2000,
          rate_limit_per_hour: null,
          query_limit_per_day: null,
          grab_limit_per_day: null,
          minimum_seeders: null,
          seed_ratio: null,
          seed_time_minutes: null,
          pack_seed_time_minutes: null,
          proxy: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
      result.indexer = true;
    }
    const client = await trx
      .selectFrom("download_clients")
      .select("id")
      .where("kind", "=", "getcomics")
      .executeTakeFirst();
    if (!client) {
      await trx
        .insertInto("download_clients")
        .values({
          id: randomUUID(),
          name: "GetComics",
          kind: "getcomics",
          enabled: 1,
          priority: 0,
          host: null,
          port: null,
          use_ssl: 1,
          url_base: null,
          username: null,
          password: null,
          api_key: null,
          category: null,
          settings: JSON.stringify({ downloadDir }),
          created_at: now,
          updated_at: now,
        })
        .execute();
      result.client = true;
    }
    await trx
      .insertInto("app_settings")
      .values({ key: BUILTIN_GETCOMICS_MARKER, value: JSON.stringify({ at: now }), updated_at: now })
      .execute();
    return result;
  });
}
