import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AppError, ErrorCode, musicRenditionAcquisitionTargetSchema } from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import { hasMusicRepresentationWriteAdmission } from "@mediarr/domain";

type Cell = {
  name: string;
  maxBytes?: number;
  numeric?: "integer" | "number";
  nullable?: boolean;
};
const id = (name: string): Cell => ({ name, maxBytes: 36 });
const text = (name: string, maxBytes = 8192, nullable = false): Cell => ({
  name,
  maxBytes,
  nullable,
});
const number = (
  name: string,
  numeric: "integer" | "number" = "integer",
  nullable = false
): Cell => ({ name, numeric, nullable });
const conflict = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.music_catalog_evidence_exceeds_its_24eb1d9314"),
    409
  );

/** Bound the exact legacy binding inputs. A subsequent capture must share this transaction/admission. */
export async function assertMusicRenditionDesiredCatalogBounded(
  db: Db,
  input: unknown
): Promise<void> {
  const parsed = musicRenditionAcquisitionTargetSchema.safeParse(input);
  if (!parsed.success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_music_catalog_target_436248621b"), 400);
  const target = parsed.data;
  const read = async (trx: Db) => {
    if (
      !hasMusicRepresentationWriteAdmission(trx, target.representationId) &&
      !(await hasConsistentReadIsolation(trx))
    )
      throw conflict();
    const postgres = isPostgresDb(trx);
    const present = await sql<{ count: number | string }>`select count(*) as count
      from music_representations as r inner join album_editions as e on e.id = r.edition_id
      where r.id = ${target.representationId} and r.edition_id = ${target.editionId}
      and e.album_group_identity_id = ${target.albumIdentityId} and r.status = 'prepared'`.execute(
      trx
    );
    if (Number(present.rows[0]?.count) !== 1) throw conflict();
    const bytes = (cell: Cell) => {
      const ref = sql.ref(cell.name);
      const value = cell.numeric ? sql`cast(${ref} as text)` : ref;
      return postgres ? sql`octet_length(${value})` : sql`length(cast(${value} as blob))`;
    };
    const safe = (cell: Cell) => {
      const ref = sql.ref(cell.name);
      const storage = postgres
        ? sql`true`
        : cell.numeric
          ? cell.numeric === "integer"
            ? sql`typeof(${ref}) = 'integer'`
            : sql`typeof(${ref}) in ('integer', 'real')`
          : sql`typeof(${ref}) = 'text'`;
      const bounded = cell.numeric
        ? sql`${ref} >= -9007199254740991.0 and ${ref} <= 9007199254740991.0`
        : sql`${bytes(cell)} <= ${cell.maxBytes!}`;
      return sql`case when ${ref} is null then ${cell.nullable === true ? sql`true` : sql`false`} else (${storage} and ${bounded}) end`;
    };
    let remainingBytes = 1048576;
    const preflight = async (
      table: string,
      cells: Cell[],
      scope: ReturnType<typeof sql>,
      maxRows: number,
      minRows = 0
    ) => {
      const valid = sql.join(cells.map(safe), sql` and `);
      const rowBytes = sql.join(
        cells.map((cell) => sql`coalesce(${bytes(cell)}, 0)`),
        sql` + `
      );
      const result = await sql<{ count: number | string; bytes: number | string; safe: number }>`
        select count(*) as count, coalesce(sum(${rowBytes}), 0) as bytes,
        coalesce(min(case when ${valid} then 1 else 0 end), 1) as safe
        from ${sql.table(table)} where ${scope}`.execute(trx);
      const row = result.rows[0];
      const count = Number(row?.count),
        size = Number(row?.bytes);
      if (
        !Number.isSafeInteger(count) ||
        count < minRows ||
        count > maxRows ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        size > remainingBytes ||
        row?.safe !== 1
      )
        throw conflict();
      remainingBytes -= size;
      return count;
    };
    const albumScope = sql`identity_id = ${target.albumIdentityId}`;
    await preflight(
      "album_groups",
      [
        id("identity_id"),
        id("artist_identity_id"),
        text("title"),
        number("release_year", "integer", true),
        text("album_type"),
      ],
      albumScope,
      1,
      1
    );
    const artistId = sql`(select artist_identity_id from album_groups where ${albumScope})`;
    await preflight(
      "artists",
      [id("identity_id"), text("name"), text("sort_name")],
      sql`identity_id = ${artistId}`,
      1,
      1
    );
    const editionScope = sql`album_group_identity_id = ${target.albumIdentityId}`;
    const editionCount = await preflight(
      "album_editions",
      [
        id("id"),
        id("album_group_identity_id"),
        text("name", 8192, true),
        number("is_default"),
        number("disc_count"),
        text("external_release_id", 8192, true),
      ],
      editionScope,
      64,
      1
    );
    // The legacy reader chooses the sole marked default, or the only Edition if none is marked.
    const defaults = await sql<{
      id: string | null;
    }>`select case when ${safe(id("id"))} then id else null end as id
      from album_editions where ${editionScope} and (is_default = 1 or ${editionCount} = 1)
      order by id limit 2`.execute(trx);
    if (defaults.rows.length !== 1 || defaults.rows[0]?.id !== target.editionId) throw conflict();
    await preflight(
      "tracks",
      [
        id("id"),
        id("album_edition_id"),
        number("disc_number"),
        number("track_number"),
        text("title"),
        text("recording_external_id", 8192, true),
        number("duration_seconds", "number", true),
      ],
      sql`album_edition_id = ${target.editionId}`,
      10000,
      1
    );
    await preflight(
      "external_aliases",
      [
        id("id"),
        id("identity_id"),
        text("provider", 256),
        text("namespace", 256),
        text("value"),
        number("confidence", "number"),
        text("verified_at", 64, true),
        text("created_at", 64),
      ],
      sql`identity_id = ${target.albumIdentityId} or identity_id = ${artistId}`,
      256
    );
  };
  try {
    if (db.isTransaction) return await read(db);
    const transaction = db.transaction();
    await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(read);
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw conflict();
  }
}
