import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { crc32 } from "node:zlib";
import { nowIso, type Db } from "@mediarr/database";
import { judgeDump, type DatRomRow, type DumpStatus, type ParsedDat } from "./gameDat.js";

/** Formats whose bytes are not the dump a DAT describes; they are never compared. */
const PACKED = new Set(["zip", "7z", "rar", "chd", "rvz", "cso", "wbfs", "gcz", "nsz", "xcz", "wia", "z64.gz"]);
/** Reading stays bounded: a larger file is reported, not hashed. */
export const MAX_DUMP_BYTES = 10 * 1024 ** 3;

const extension = (path: string) => (path.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "");
const basename = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** Store (or replace, by header name) one parsed DAT. Returns its id and ROM count. */
export async function importGameDat(
  db: Db,
  dat: ParsedDat,
  meta: { fileName: string | null; sha256: string; importedBy: string | null }
): Promise<{ id: string; name: string; romCount: number; replaced: boolean; source: ParsedDat["source"] }> {
  return db.transaction().execute(async (trx) => {
    const existing = await trx.selectFrom("game_dat_files").select("id").where("name", "=", dat.name).executeTakeFirst();
    if (existing) {
      await trx.deleteFrom("game_dat_roms").where("dat_id", "=", existing.id).execute();
      await trx.deleteFrom("game_dat_files").where("id", "=", existing.id).execute();
    }
    const id = randomUUID();
    await trx
      .insertInto("game_dat_files")
      .values({
        id,
        name: dat.name,
        description: dat.description,
        version: dat.version,
        source: dat.source,
        file_name: meta.fileName,
        sha256: meta.sha256,
        rom_count: dat.roms.length,
        imported_at: nowIso(),
        imported_by: meta.importedBy,
      })
      .execute();
    for (let index = 0; index < dat.roms.length; index += 500) {
      await trx
        .insertInto("game_dat_roms")
        .values(
          dat.roms.slice(index, index + 500).map((rom) => ({
            dat_id: id,
            game_name: rom.gameName,
            rom_name: rom.romName,
            rom_name_lower: rom.romName.toLowerCase(),
            size_bytes: rom.sizeBytes,
            crc32: rom.crc32,
            md5: rom.md5,
            sha1: rom.sha1,
          }))
        )
        .execute();
    }
    return { id, name: dat.name, romCount: dat.roms.length, replaced: Boolean(existing), source: dat.source };
  });
}

export async function listGameDats(db: Db) {
  return (
    await db
      .selectFrom("game_dat_files")
      .select(["id", "name", "version", "source", "rom_count", "imported_at"])
      .orderBy("name")
      .execute()
  ).map((row) => ({ id: row.id, name: row.name, version: row.version, source: row.source, romCount: Number(row.rom_count), importedAt: row.imported_at }));
}

/** Read-only streaming CRC32 + SHA-1 of one file. */
export async function hashFile(path: string): Promise<{ crc32: string; sha1: string }> {
  const sha1 = createHash("sha1");
  let crc = 0;
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 }) as AsyncIterable<Buffer>) {
    sha1.update(chunk);
    crc = crc32(chunk, crc);
  }
  return { crc32: (crc >>> 0).toString(16).padStart(8, "0"), sha1: sha1.digest("hex") };
}

interface EditionFile {
  editionId: string;
  fileAssetId: string | null;
  path: string | null;
  directory: boolean;
  sizeBytes: number | null;
  mtime: string | null;
  missing: boolean;
}

async function editionFiles(db: Db, gameId: string): Promise<EditionFile[]> {
  const rows = await db
    .selectFrom("game_editions as e")
    .leftJoin("file_assets as f", "f.id", "e.file_asset_id")
    .select(["e.id", "e.file_asset_id", "e.directory_path", "f.path", "f.size_bytes", "f.mtime", "f.missing_since"])
    .where("e.game_identity_id", "=", gameId)
    .orderBy("e.id")
    .execute();
  return rows.map((row) => ({
    editionId: row.id,
    fileAssetId: row.file_asset_id,
    path: row.path ?? row.directory_path,
    directory: row.directory_path !== null && row.file_asset_id === null,
    sizeBytes: row.size_bytes === null ? null : Number(row.size_bytes),
    mtime: row.mtime,
    missing: Boolean(row.missing_since) || (row.file_asset_id !== null && !row.path),
  }));
}

export type DumpRowState = DumpStatus | "not-checked" | "packed" | "folder" | "missing" | "too-large" | "unreadable";

export interface DumpCheckRow {
  editionId: string;
  name: string | null;
  state: DumpRowState;
  checkedAt: string | null;
  datName: string | null;
  knownName: string | null;
}

/**
 * Per edition: the stored hashes judged against every imported DAT right now (a newly imported
 * DAT applies without hashing again). Hashes are only reused while size and mtime are unchanged.
 */
export async function readGameDumpChecks(db: Db, gameId: string): Promise<{ datCount: number; rows: DumpCheckRow[] }> {
  const datCount = Number(
    (await db.selectFrom("game_dat_files").select((eb) => eb.fn.countAll<number>().as("n")).executeTakeFirst())?.n ?? 0
  );
  const files = await editionFiles(db, gameId);
  const rows: DumpCheckRow[] = [];
  for (const file of files) {
    const name = file.path ? basename(file.path) : null;
    const base = { editionId: file.editionId, name, checkedAt: null, datName: null, knownName: null };
    if (file.directory) { rows.push({ ...base, state: "folder" }); continue; }
    if (!file.fileAssetId || !file.path || file.missing) { rows.push({ ...base, state: "missing" }); continue; }
    if (PACKED.has(extension(file.path))) { rows.push({ ...base, state: "packed" }); continue; }
    const check = await db.selectFrom("game_dump_checks").selectAll().where("file_asset_id", "=", file.fileAssetId).executeTakeFirst();
    const current = check && Number(check.size_bytes) === file.sizeBytes && check.mtime === file.mtime;
    if (!check || !current) { rows.push({ ...base, state: "not-checked" }); continue; }
    if (check.note === "too-large" || check.note === "unreadable") { rows.push({ ...base, state: check.note, checkedAt: check.checked_at }); continue; }
    const candidates: DatRomRow[] = await db
      .selectFrom("game_dat_roms as r")
      .innerJoin("game_dat_files as d", "d.id", "r.dat_id")
      .select(["d.name as dat_name", "r.game_name", "r.rom_name", "r.size_bytes", "r.crc32", "r.sha1"])
      .where((eb) =>
        eb.or([
          ...(check.sha1 ? [eb("r.sha1", "=", check.sha1)] : []),
          ...(check.crc32 ? [eb("r.crc32", "=", check.crc32)] : []),
          eb("r.rom_name_lower", "=", name!.toLowerCase()),
        ])
      )
      .limit(50)
      .execute();
    const match = judgeDump({ name: name!, sizeBytes: Number(check.size_bytes), crc32: check.crc32, sha1: check.sha1 }, candidates);
    rows.push({ ...base, state: match.status, checkedAt: check.checked_at, datName: match.datName, knownName: match.gameName });
  }
  return { datCount, rows };
}

/**
 * Hash every hashable file of one game whose stored hashes are stale. Read-only on the files;
 * writes only `game_dump_checks`. One game at a time per process keeps disk reads bounded.
 */
export async function hashGameDumps(db: Db, gameId: string): Promise<number> {
  let hashed = 0;
  for (const file of await editionFiles(db, gameId)) {
    if (file.directory || !file.fileAssetId || !file.path || file.missing || PACKED.has(extension(file.path))) continue;
    const check = await db.selectFrom("game_dump_checks").select(["size_bytes", "mtime", "note"]).where("file_asset_id", "=", file.fileAssetId).executeTakeFirst();
    if (check && Number(check.size_bytes) === file.sizeBytes && check.mtime === file.mtime && check.note !== "unreadable") continue;
    let result: { crc32: string | null; sha1: string | null; note: string | null };
    try {
      const info = await stat(file.path);
      result = info.size > MAX_DUMP_BYTES ? { crc32: null, sha1: null, note: "too-large" } : { ...(await hashFile(file.path)), note: null };
    } catch {
      result = { crc32: null, sha1: null, note: "unreadable" };
    }
    const values = {
      size_bytes: file.sizeBytes ?? 0,
      mtime: file.mtime,
      crc32: result.crc32,
      sha1: result.sha1,
      checked_at: nowIso(),
      note: result.note,
    };
    await db
      .insertInto("game_dump_checks")
      .values({ file_asset_id: file.fileAssetId, ...values })
      .onConflict((oc) => oc.column("file_asset_id").doUpdateSet(values))
      .execute();
    hashed++;
  }
  return hashed;
}
