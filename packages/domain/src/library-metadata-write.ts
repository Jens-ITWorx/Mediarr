import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import { isPartialCalendarDate } from "@mediarr/contracts";

export type LibraryMetadataDomain = "movie" | "series" | "book" | "album";
export type LibraryMetadataField = "title" | "year";
export type AlbumMetadataField = LibraryMetadataField | "firstReleaseDate";

export class LibraryMetadataError extends Error {
  constructor(
    message: string,
    readonly statusCode: 400 | 404 | 409 = 400
  ) {
    super(message);
    this.name = "LibraryMetadataError";
  }
}

export interface AlbumMetadataReadiness {
  canChange: boolean;
  reason: string | null;
}
const albumAdmissions = new WeakMap<Db, Set<string>>();
const editionLimit = 64;
const editionIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

async function albumEditions(db: Db, albumId: string) {
  return db
    .selectFrom("album_editions")
    .select(sql<string | null>`case when length(id) = 36 then id else null end`.as("id"))
    .where("album_group_identity_id", "=", albumId)
    .orderBy("id")
    .limit(editionLimit + 1)
    .execute();
}

async function albumReadiness(db: Db, albumId: string): Promise<AlbumMetadataReadiness> {
  const editions = await albumEditions(db, albumId);
  if (editions.length > editionLimit || editions.some((e) => !e.id || !editionIdPattern.test(e.id)))
    return {
      canChange: false,
      reason: "Album edition evidence is incomplete or exceeds the edit limit.",
    };
  const ids = editions.map((e) => e.id!);
  if (ids.length) {
    // Intent payloads and historical paths are not needed to protect unresolved materialization.
    const unresolved = await db
      .selectFrom("music_import_fulfillments")
      .select(sql<number>`1`.as("present"))
      .where("edition_id", "in", ids)
      .where((eb) =>
        eb.or([
          eb("status", "!=", "completed"),
          eb("file_asset_id", "is", null),
          eb("completed_at", "is", null),
          eb("execution_token", "is not", null),
          eb("execution_owner", "is not", null),
          eb("execution_phase", "is not", null),
          eb.not(
            eb.exists(
              eb
                .selectFrom("file_assets")
                .select("id")
                .whereRef("file_assets.id", "=", "music_import_fulfillments.file_asset_id")
            )
          ),
          eb.not(
            eb.exists(
              eb
                .selectFrom("import_plans")
                .select("id")
                .whereRef("import_plans.id", "=", "music_import_fulfillments.plan_id")
                .where("import_plans.status", "=", "completed")
                .where("import_plans.completed_at", "is not", null)
            )
          ),
        ])
      )
      .limit(1)
      .executeTakeFirst();
    if (unresolved)
      return {
        canChange: false,
        reason: "An unresolved Music import must be recovered before album metadata changes.",
      };
  }
  return { canChange: true, reason: null };
}

/** Advisory read only; writers repeat this under album and complete edition admission. */
export async function readAlbumMetadataReadiness(
  db: Db,
  albumId: string
): Promise<AlbumMetadataReadiness> {
  const read = async (trx: Db) => {
    if (
      !(await trx
        .selectFrom("album_groups")
        .select(sql<number>`1`.as("present"))
        .where("identity_id", "=", albumId)
        .executeTakeFirst())
    )
      throw new LibraryMetadataError("Album not found", 404);
    return albumReadiness(trx, albumId);
  };
  if (db.isTransaction) return read(db);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(read);
}

/** Small, SQL-bounded canonical projection shared by album review and writers. */
export async function readAlbumMetadataCanonical(db: Db, albumId: string) {
  const row = await db
    .selectFrom("album_groups")
    .select(
      sql<
        string | null
      >`case when ${isPostgresDb(db) ? sql`octet_length(title)` : sql`length(cast(title as blob))`} <= 4000 then title else null end`.as(
        "title"
      )
    )
    .select(["release_year"])
    .select(
      sql<
        string | null
      >`case when first_release_date is null or length(first_release_date) <= 10 then first_release_date else 'invalid' end`.as(
        "first_release_date"
      )
    )
    .where("identity_id", "=", albumId)
    .executeTakeFirst();
  if (!row) throw new LibraryMetadataError("Album not found", 404);
  if (
    typeof row.title !== "string" ||
    !row.title.trim() ||
    row.title.length > 1000 ||
    /[\u0000-\u001f\u007f-\u009f]/.test(row.title)
  )
    throw new LibraryMetadataError("Album metadata is invalid or exceeds the review limit", 409);
  try {
    validateLibraryMetadataValue("year", row.release_year);
    validateLibraryMetadataValue("firstReleaseDate", row.first_release_date);
    if (
      row.first_release_date !== null &&
      Number(row.first_release_date.slice(0, 4)) !== row.release_year
    )
      throw new Error("Conflicting date and year");
  } catch {
    throw new LibraryMetadataError("Album date or year is invalid", 409);
  }
  return { title: row.title, year: row.release_year, firstReleaseDate: row.first_release_date };
}

/** Acquire the item before metadata rows. No-op UPDATE also acquires SQLite's writer before reads. */
export async function withLibraryMetadataWrite<T>(
  db: Db,
  identityId: string,
  edit: (trx: Db, domain: LibraryMetadataDomain | null) => Promise<T>
): Promise<T> {
  if (db.isTransaction && albumAdmissions.get(db)?.has(identityId)) return edit(db, "album");
  let albumAdmission = false;
  const locked = async (trx: Db): Promise<T> => {
    const movie = await trx
      .updateTable("movies")
      .set({ identity_id: identityId })
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    const series = await trx
      .updateTable("series")
      .set({ identity_id: identityId })
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    const movieExists = Number(movie.numUpdatedRows) > 0;
    const seriesExists = Number(series.numUpdatedRows) > 0;
    const work = await trx
      .updateTable("works")
      .set({ identity_id: identityId })
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    const workExists = Number(work.numUpdatedRows) > 0;
    albumAdmission = !movieExists && !seriesExists && !workExists;
    const album = isPostgresDb(trx)
      ? await trx
          .selectFrom("album_groups")
          .select("identity_id")
          .where("identity_id", "=", identityId)
          .forUpdate()
          .noWait()
          .executeTakeFirst()
      : await trx
          .updateTable("album_groups")
          .set({ title: sql.ref("title") })
          .where("identity_id", "=", identityId)
          .returning("identity_id")
          .executeTakeFirst();
    if (!album) albumAdmission = false;
    if (Number(movieExists) + Number(seriesExists) + Number(workExists) + Number(!!album) > 1)
      throw new LibraryMetadataError("Ambiguous library identity", 409);
    if (album) {
      if (isPostgresDb(trx) && (await hasConsistentReadIsolation(trx)))
        throw new LibraryMetadataError(
          "Album metadata requires a fresh READ COMMITTED transaction",
          409
        );
      const editions = await albumEditions(trx, identityId);
      // Overbound albums may still unlock or retain candidates, but never change canonical values.
      if (
        editions.length <= editionLimit &&
        editions.every((e) => e.id && editionIdPattern.test(e.id))
      ) {
        if (isPostgresDb(trx) && editions.length)
          await trx
            .selectFrom("album_editions")
            .select("id")
            .where(
              "id",
              "in",
              editions.map((e) => e.id!)
            )
            .orderBy("id")
            .forUpdate()
            .noWait()
            .execute();
      }
      const admitted = albumAdmissions.get(trx) ?? new Set<string>();
      admitted.add(identityId);
      albumAdmissions.set(trx, admitted);
      try {
        return await edit(trx, "album");
      } finally {
        admitted.delete(identityId);
        if (!admitted.size) albumAdmissions.delete(trx);
      }
    }
    return edit(trx, movieExists ? "movie" : seriesExists ? "series" : workExists ? "book" : null);
  };
  try {
    return await (db.isTransaction ? locked(db) : db.transaction().execute(locked));
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : null;
    if (
      albumAdmission &&
      ["SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT", "SQLITE_LOCKED", "40001", "40P01", "55P03"].includes(
        String(code)
      )
    )
      throw new LibraryMetadataError(
        "Metadata is being changed; retry the complete operation",
        409
      );
    throw error;
  }
}

export function validateLibraryMetadataValue(
  field: AlbumMetadataField,
  value: unknown
): string | number | null {
  if (field === "firstReleaseDate") {
    if (value !== null && !isPartialCalendarDate(value))
      throw new LibraryMetadataError(
        "First release date must be a real YYYY, YYYY-MM or YYYY-MM-DD date, or null"
      );
    return value as string | null;
  }
  if (field === "title") {
    if (typeof value !== "string" || value.trim().length === 0 || value.length > 1000)
      throw new LibraryMetadataError("Title must contain 1–1000 characters");
    return value.trim();
  }
  if (
    value !== null &&
    (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 9999)
  )
    throw new LibraryMetadataError("Year must be an integer from 1 to 9999, or null");
  return value as number | null;
}
