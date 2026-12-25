import { randomUUID } from "node:crypto";
import {
  isPartialCalendarDate,
  musicEditionCreditsSchema,
  type MusicEditionCredits,
} from "@mediarr/contracts";
import type { Db, FileAssetsTable, TracksTable } from "@mediarr/database";
import { hasConsistentReadIsolation, isPostgresDb, sql, nowIso } from "@mediarr/database";
import { IdentityRepository } from "./identity.js";

export class MusicEditionWriteError extends Error {
  constructor(
    message: string,
    public readonly statusCode: 404 | 409 = 409,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "MusicEditionWriteError";
  }
}

export class MusicFileWriteError extends Error {
  constructor(
    message: string,
    public readonly statusCode: 404 | 409 = 409,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "MusicFileWriteError";
  }
}

/** File first, then edition/track admission when needed. Errors must unwind caller transactions. */
export async function withMusicFileWrite<T>(
  db: Db,
  fileAssetId: string,
  edit: (trx: Db) => Promise<T>,
  options: { derivationId?: string } = {}
): Promise<T> {
  const admitted = async (trx: Db): Promise<T> => {
    if (isPostgresDb(trx)) {
      if (await hasConsistentReadIsolation(trx))
        throw new MusicFileWriteError(
          "Music file changes require a fresh READ COMMITTED transaction; retry."
        );
      // A no-op UPDATE only takes NO KEY UPDATE, which does not exclude foreign FK inserts.
      const file = await trx
        .selectFrom("file_assets")
        .select("id")
        .where("id", "=", fileAssetId)
        .forUpdate()
        .executeTakeFirst();
      if (!file) throw new MusicFileWriteError("Music file not found", 404);
    } else {
      const file = await trx
        .updateTable("file_assets")
        .set({ updated_at: sql.ref("updated_at") })
        .where("id", "=", fileAssetId)
        .executeTakeFirst();
      if (Number(file.numUpdatedRows) !== 1)
        throw new MusicFileWriteError("Music file not found", 404);
    }
    if (
      await trx
        .selectFrom("music_representation_files")
        .select("file_asset_id")
        .where("file_asset_id", "=", fileAssetId)
        .limit(1)
        .executeTakeFirst()
    )
      throw new MusicFileWriteError(
        "Music representation files require a representation-aware writer."
      );
    let claim = trx
      .selectFrom("staged_derivations")
      .select(sql<number>`1`.as("claimed"))
      .where("active_source_file_asset_id", "=", fileAssetId);
    // This exemption is supplied only by a trusted, currently guarded derivation executor.
    if (options.derivationId !== undefined) {
      if (
        typeof options.derivationId !== "string" ||
        !options.derivationId.length ||
        options.derivationId.length > 256
      )
        throw new MusicFileWriteError("Invalid staged derivation ownership exemption.");
      claim = claim.where("id", "!=", options.derivationId);
    }
    if (await claim.limit(1).executeTakeFirst())
      throw new MusicFileWriteError(
        "Finish or review the active staged derivation before changing its original Music file."
      );
    return edit(trx);
  };
  if (db.isTransaction) return admitted(db);
  const transaction = db.transaction();
  return (isPostgresDb(db) ? transaction.setIsolationLevel("read committed") : transaction).execute(
    admitted
  );
}

/** Caller transactions must roll back on errors; PostgreSQL NOWAIT aborts that transaction. */
export async function withMusicEditionWrite<T>(
  db: Db,
  editionId: string,
  edit: (trx: Db) => Promise<T>
): Promise<T> {
  const admitted = async (trx: Db): Promise<T> => {
    if (isPostgresDb(trx) && (await hasConsistentReadIsolation(trx)))
      throw new MusicEditionWriteError(
        "Music edition changes require a fresh READ COMMITTED transaction; retry."
      );
    // SQLite takes its writer before reads. PostgreSQL serializes writers for this edition.
    const locked = await trx
      .updateTable("album_editions")
      .set({ disc_count: sql.ref("disc_count") })
      .where("id", "=", editionId)
      .executeTakeFirst();
    if (Number(locked.numUpdatedRows) !== 1)
      throw new MusicEditionWriteError("Music edition not found", 404);
    if (isPostgresDb(trx)) {
      try {
        // Prepared slot inserts also acquire a parent key-share lock; exclude them before reads.
        await trx
          .selectFrom("album_editions")
          .select("id")
          .where("id", "=", editionId)
          .forUpdate()
          .noWait()
          .executeTakeFirst();
        // FK mapping inserts take track key-share locks, not edition locks. Block them before
        // checking mappings; NOWAIT avoids cycles with multi-track mapping writers.
        await trx
          .selectFrom("tracks")
          .select("id")
          .where("album_edition_id", "=", editionId)
          .orderBy("id")
          .forUpdate()
          .noWait()
          .execute();
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "55P03")
          throw new MusicEditionWriteError(
            "Music tracks are being changed; retry the complete operation.",
            409,
            { cause: error }
          );
        throw error;
      }
    }
    if (
      await trx
        .selectFrom("music_representations")
        .select("id")
        .where("edition_id", "=", editionId)
        .limit(1)
        .executeTakeFirst()
    )
      throw new MusicEditionWriteError(
        "Music representations require a representation-aware edition writer."
      );
    return edit(trx);
  };
  if (db.isTransaction) return admitted(db);
  const transaction = db.transaction();
  return (isPostgresDb(db) ? transaction.setIsolationLevel("read committed") : transaction).execute(
    admitted
  );
}

/** Membership counts a physical asset once even when several tracks/editions share it. */
/**
 * OM004: track counts of an album's default edition — all tracks, and tracks with a present
 * (not missing) file. "Incomplete" means some but not all tracks have a file.
 */
export function musicAlbumTrackCountsSql(identityRef: string) {
  const owner = sql.ref(identityRef);
  const edition = sql`(select count_edition.id from album_editions as count_edition
    where count_edition.album_group_identity_id = ${owner}
    order by count_edition.is_default desc, count_edition.id limit 1)`;
  const tracks = sql<number>`(select count(*) from tracks as count_track where count_track.album_edition_id = ${edition})`;
  const present = sql<number>`(select count(*) from tracks as present_track
    where present_track.album_edition_id = ${edition} and exists (
      select 1 from track_file_mappings as present_mapping
      join file_assets as present_file on present_file.id = present_mapping.file_asset_id
      where present_mapping.track_id = present_track.id and present_file.missing_since is null))`;
  // One pass over the default edition's tracks: the two-count form looked the edition up three times
  // and checked every track's file twice per album (3.8 s for the Incomplete chip on live).
  const hasFile = sql`case when exists (
      select 1 from track_file_mappings as present_mapping
      join file_assets as present_file on present_file.id = present_mapping.file_asset_id
      where present_mapping.track_id = present_track.id and present_file.missing_since is null) then 1 else 0 end`;
  const incomplete = sql<boolean>`coalesce((select case when sum(${hasFile}) > 0 and sum(${hasFile}) < count(*) then 1 else 0 end
    from tracks as present_track where present_track.album_edition_id = ${edition}), 0) = 1`;
  return { tracks, present, incomplete };
}

/** Canonical track durations are INTEGER seconds, matching the MusicBrainz producer's rounding. */
function canonicalTrackDurationSeconds(seconds: number | null | undefined): number | null {
  return seconds == null ? null : Math.round(seconds);
}

/**
 * OM010: the audio family of a file path by extension, the same buckets the album badge uses.
 * Kept in SQL so "mixed quality" filters and counts across the whole library, not one page.
 */
function audioFamilySql(pathRef: ReturnType<typeof sql.ref>) {
  return sql<string>`case
    when lower(${pathRef}) like '%.flac' then 'flac'
    when lower(${pathRef}) like '%.mp3' then 'mp3'
    when lower(${pathRef}) like '%.m4a' or lower(${pathRef}) like '%.aac' or lower(${pathRef}) like '%.mp4' then 'm4a'
    when lower(${pathRef}) like '%.opus' then 'opus'
    when lower(${pathRef}) like '%.ogg' or lower(${pathRef}) like '%.oga' then 'ogg'
    when lower(${pathRef}) like '%.wav' then 'wav'
    when lower(${pathRef}) like '%.aif' or lower(${pathRef}) like '%.aiff' then 'aiff'
    when lower(${pathRef}) like '%.wv' then 'wavpack'
    when lower(${pathRef}) like '%.ape' then 'ape'
    when lower(${pathRef}) like '%.dsf' or lower(${pathRef}) like '%.dff' then 'dsd'
    else 'other' end`;
}

/** OM010: the album's present default-edition files span more than one audio family. */
export function musicAlbumMixedFormatSql(identityRef: string) {
  const owner = sql.ref(identityRef);
  const edition = sql`(select mix_edition.id from album_editions as mix_edition
    where mix_edition.album_group_identity_id = ${owner}
    order by mix_edition.is_default desc, mix_edition.id limit 1)`;
  return sql<boolean>`((select count(distinct ${audioFamilySql(sql.ref("mix_file.path"))})
    from tracks as mix_track
    join track_file_mappings as mix_mapping on mix_mapping.track_id = mix_track.id
    join file_assets as mix_file on mix_file.id = mix_mapping.file_asset_id
    where mix_track.album_edition_id = ${edition} and mix_file.missing_since is null) > 1)`;
}

/** MusicBrainz's special-purpose "Various Artists" artist. */
export const VARIOUS_ARTISTS_MBID = "89ad4ac3-39f7-470e-963a-56509c546377";

/**
 * OM016: an artist row is the Various Artists pseudo-artist when it carries the MusicBrainz
 * special-purpose MBID, or (for imports without a match) its name is literally "Various Artists".
 */
export function variousArtistsSql(artistRef: string) {
  const artist = sql.ref(artistRef);
  const name = sql.ref(artistRef.replace(/identity_id$/, "name"));
  return sql<boolean>`(lower(trim(${name})) in ('various artists', 'various', 'va') or exists (
    select 1 from external_aliases as va_alias where va_alias.identity_id = ${artist}
      and va_alias.provider = 'musicbrainz' and va_alias.namespace = 'artist'
      and lower(va_alias.value) = ${VARIOUS_ARTISTS_MBID}))`;
}

export function musicDiskSizeSql(identityRef: string, scope: "album" | "artist" = "album") {
  const owner = sql.ref(identityRef);
  const parent =
    scope === "album"
      ? sql`disk_album.identity_id = ${owner}`
      : sql`disk_album.artist_identity_id = ${owner}`;
  // Floating accumulation prevents SQLite overflow; only safe integer byte totals are public.
  return sql<number | null>`(select case
    when count(*) <> count(disk_file.size_bytes) or min(disk_file.size_bytes) < 0
      or sum(case when disk_file.size_bytes <> cast(disk_file.size_bytes as bigint) then 1 else 0 end) > 0
      or max(disk_file.size_bytes) > ${Number.MAX_SAFE_INTEGER}
      or sum(disk_file.size_bytes * 1.0) > ${Number.MAX_SAFE_INTEGER} then null
    else coalesce(sum(disk_file.size_bytes * 1.0), 0) end
    from file_assets as disk_file
    where disk_file.missing_since is null and disk_file.id in (
      select disk_mapping.file_asset_id from track_file_mappings as disk_mapping
      join tracks as disk_track on disk_track.id = disk_mapping.track_id
      join album_editions as disk_edition on disk_edition.id = disk_track.album_edition_id
      join album_groups as disk_album on disk_album.identity_id = disk_edition.album_group_identity_id
      where ${parent}
      union
      select disk_assignment.file_asset_id from music_file_assignments as disk_assignment
      join album_groups as disk_album on disk_album.identity_id = disk_assignment.album_identity_id
      where ${parent}
      union
      select disk_rendition.file_asset_id from music_representation_files as disk_rendition
      join music_representations as disk_slot on disk_slot.id = disk_rendition.representation_id
        and disk_slot.edition_id = disk_rendition.edition_id
      join tracks as disk_track on disk_track.id = disk_rendition.track_id
        and disk_track.album_edition_id = disk_rendition.edition_id
      join album_editions as disk_edition on disk_edition.id = disk_rendition.edition_id
      join album_groups as disk_album on disk_album.identity_id = disk_edition.album_group_identity_id
      where ${parent}
      union
      select disk_derivation.derived_file_asset_id from staged_derivations as disk_derivation
      join music_representation_files as disk_source on disk_source.file_asset_id = disk_derivation.source_file_asset_id
      join music_representations as disk_slot on disk_slot.id = disk_source.representation_id
        and disk_slot.edition_id = disk_source.edition_id
      join tracks as disk_track on disk_track.id = disk_source.track_id
        and disk_track.album_edition_id = disk_source.edition_id
      join album_editions as disk_edition on disk_edition.id = disk_source.edition_id
      join album_groups as disk_album on disk_album.identity_id = disk_edition.album_group_identity_id
      join file_assets as disk_derived on disk_derived.id = disk_derivation.derived_file_asset_id
      join ownership_claims as disk_claim on disk_claim.owner_kind = 'library'
        and disk_claim.owner_ref = disk_derived.id and disk_claim.path = disk_derived.path and disk_claim.active = 1
      join physical_files as disk_physical on disk_physical.id = disk_claim.physical_file_id
        and disk_physical.device_id = disk_derived.device_id and disk_physical.inode = disk_derived.inode
      join import_plans as disk_placement on disk_placement.id = disk_derivation.placement_plan_id
        and disk_placement.status = 'completed' and disk_placement.completed_at is not null
      where ${parent} and disk_derivation.resource_ref = ('album:' || disk_album.identity_id)
        and disk_derivation.kind in ('flac_tags', 'mp3_tags') and disk_derivation.phase = 'completed'
        and disk_derivation.derived_file_asset_id <> disk_derivation.source_file_asset_id
        and disk_derivation.active_source_file_asset_id is null and disk_derivation.completed_at is not null
        and disk_derivation.execution_job_id is null and disk_derivation.execution_owner is null
        and disk_derivation.execution_token is null and disk_derivation.execution_generation is null
        and disk_derivation.sealed_evidence is not null and disk_derivation.placement_receipt is not null
    ))`;
}

export interface MusicArtistMonitoring {
  artist: boolean;
  effective: boolean;
}
export interface MusicAlbumMonitoring {
  album: boolean;
  artist: boolean;
  effective: boolean;
}
export function musicArtistMonitoring(
  value: number | null | undefined
): MusicArtistMonitoring | null {
  return value === 0 || value === 1 ? { artist: value === 1, effective: value === 1 } : null;
}
export function musicAlbumMonitoring(
  album: number,
  artist: number | null | undefined
): MusicAlbumMonitoring | null {
  if ((album !== 0 && album !== 1) || (artist !== 0 && artist !== 1)) return null;
  return { album: album === 1, artist: artist === 1, effective: album === 1 && artist === 1 };
}

export interface AlbumAggregate {
  identityId: string;
  artistIdentityId: string;
  title: string;
  releaseYear: number | null;
  albumType: string;
  monitored: boolean;
  editions: {
    id: string;
    name: string | null;
    isDefault: boolean;
    discCount: number;
    tracks: (TrackView & { files: FileAssetsTable[] })[];
  }[];
}

export interface TrackView {
  id: string;
  discNumber: number;
  trackNumber: number;
  title: string;
  monitored: boolean;
  recordingExternalId: string | null;
}

/**
 * Music domain: Artist → AlbumGroup → AlbumEdition → Disc/Track → TrackFileMapping.
 * An album release is NOT a generic child folder (DOMAIN_MODEL). Shared physical files (one
 * file backing several linked recordings) are a first-class case: unmapping a track NEVER
 * touches the file — file deletion is exclusively an integrity-center/recycle decision.
 */
export class MusicRepository {
  readonly #identities: IdentityRepository;

  constructor(private readonly db: Db) {
    this.#identities = new IdentityRepository(db);
  }

  /** Every artist with a live album count — the Artists library view. */
  async listArtists(): Promise<
    {
      identityId: string;
      name: string;
      sortName: string;
      monitored: boolean;
      monitoring: MusicArtistMonitoring | null;
      albumCount: number;
      /** OM014: when the artist entered the library (ISO). */
      addedAt: string;
      /** OM016: the Various Artists pseudo-artist; its releases belong in Compilations. */
      variousArtists: boolean;
    }[]
  > {
    const rows = await this.db
      .selectFrom("artists")
      .leftJoin("album_groups", "album_groups.artist_identity_id", "artists.identity_id")
      .select(({ fn }) => [
        "artists.identity_id as identityId",
        "artists.name as name",
        "artists.sort_name as sortName",
        "artists.monitored as monitored",
        "artists.added_at as addedAt",
        variousArtistsSql("artists.identity_id").as("variousArtists"),
        fn.count<number>("album_groups.identity_id").as("albumCount"),
      ])
      .groupBy(["artists.identity_id", "artists.name", "artists.monitored", "artists.sort_name", "artists.added_at"])
      .orderBy("artists.sort_name")
      .execute();
    return rows.map((r) => ({
      identityId: r.identityId,
      name: r.name,
      sortName: r.sortName,
      monitored: r.monitored === 1,
      monitoring: musicArtistMonitoring(r.monitored),
      albumCount: Number(r.albumCount),
      addedAt: r.addedAt,
      variousArtists: Boolean(r.variousArtists),
    }));
  }

  /** Every album group with its artist's name — the Albums library view. */
  async listAlbums(): Promise<
    {
      identityId: string;
      title: string;
      artistName: string;
      releaseYear: number | null;
      albumType: string;
      monitored: boolean;
      monitoring: MusicAlbumMonitoring | null;
    }[]
  > {
    const rows = await this.db
      .selectFrom("album_groups")
      .innerJoin("artists", "artists.identity_id", "album_groups.artist_identity_id")
      .select([
        "album_groups.identity_id as identityId",
        "album_groups.title as title",
        "artists.name as artistName",
        "album_groups.release_year as releaseYear",
        "album_groups.album_type as albumType",
        "album_groups.monitored as monitored",
        "artists.monitored as artistMonitored",
      ])
      .orderBy("artists.sort_name")
      .orderBy("album_groups.release_year")
      .execute();
    return rows.map((r) => ({
      identityId: r.identityId,
      title: r.title,
      artistName: r.artistName,
      releaseYear: r.releaseYear,
      albumType: r.albumType,
      monitored: r.monitored === 1,
      monitoring: musicAlbumMonitoring(r.monitored, r.artistMonitored),
    }));
  }

  /** Bounded library view; count and page use identical literal search predicates. */
  async listAlbumsPage(input: {
    limit: number;
    offset: number;
    q?: string;
    monitored?: "all" | "true" | "false";
    sort?: "size" | "added";
    order?: "asc" | "desc";
    complete?: "incomplete";
    /** OM016: only releases credited to the Various Artists pseudo-artist. */
    compilations?: "only";
    /** OM010: only albums whose files mix audio formats. */
    quality?: "mixed";
    /** OM022: a decade start year (1970, 1980, ...); albums released in that decade. */
    decade?: number;
  }, options: {
    /**
     * Reuses the whole-library counts of an unchanged filter (the Incomplete and Mixed chips walk
     * every album's tracks: ~0.4 s per page on a live library). Paging and sorting never change
     * them, so the caller keys only on the filter.
     */
    summary?: <T>(compute: () => Promise<T>) => Promise<T>;
  } = {}) {
    if (
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 100 ||
      !Number.isSafeInteger(input.offset) ||
      input.offset < 0
    )
      throw new Error("Invalid album page bounds");
    const base = this.db
      .selectFrom("album_groups")
      .innerJoin("artists", "artists.identity_id", "album_groups.artist_identity_id")
      .innerJoin("media_identities", "media_identities.id", "album_groups.identity_id");
    let filtered = base;
    if (input.compilations === "only") filtered = filtered.where(variousArtistsSql("artists.identity_id"));
    if (input.q) {
      const pattern = `%${input.q.replace(/[!%_]/g, (char) => `!${char}`)}%`;
      filtered = filtered.where(
        sql<boolean>`(lower(album_groups.title) like lower(${pattern}) escape '!' or lower(artists.name) like lower(${pattern}) escape '!')`
      );
    }
    if (input.monitored === "true" || input.monitored === "false")
      filtered = filtered.where("album_groups.monitored", "=", input.monitored === "true" ? 1 : 0);
    const counts = musicAlbumTrackCountsSql("album_groups.identity_id");
    // OM004: the Incomplete chip counts within the other filters, so it says what it would show.
    const incompleteQuery = filtered
      .where(counts.incomplete)
      .select(({ fn }) => fn.countAll<number>().as("count"));
    // OM010: like Incomplete, the Mixed chip counts within the other filters.
    const mixed = musicAlbumMixedFormatSql("album_groups.identity_id");
    const mixedQuery = filtered
      .where(mixed)
      .select(({ fn }) => fn.countAll<number>().as("count"));
    if (input.complete === "incomplete") filtered = filtered.where(counts.incomplete);
    if (input.quality === "mixed") filtered = filtered.where(mixed);
    // OM022: decade chips count within every other filter, so each chip says what it would show.
    const decadeQuery = filtered
      .where("album_groups.release_year", "is not", null)
      .select([
        sql<number>`(album_groups.release_year / 10) * 10`.as("decade"),
        ({ fn }) => fn.countAll<number>().as("count"),
      ])
      .groupBy(sql`(album_groups.release_year / 10) * 10`);
    if (input.decade !== undefined) {
      if (!Number.isSafeInteger(input.decade) || input.decade % 10 !== 0) throw new Error("Invalid album decade");
      filtered = filtered
        .where("album_groups.release_year", ">=", input.decade)
        .where("album_groups.release_year", "<=", input.decade + 9);
    }
    const size = musicDiskSizeSql("album_groups.identity_id");
    let ordered = filtered;
    if (input.sort === "size") {
      ordered = ordered
        .orderBy(sql<number>`case when ${size} is null then 1 else 0 end`)
        .orderBy(size, input.order ?? "asc");
    } else if (input.sort === "added") {
      // OM014: newest additions first by default; the album identity's creation is its arrival.
      ordered = ordered.orderBy("media_identities.created_at", input.order ?? "desc");
    } else {
      ordered = ordered
        .orderBy("artists.sort_name")
        .orderBy(sql<number>`case when album_groups.release_year is null then 0 else 1 end`)
        .orderBy("album_groups.release_year");
    }
    // The page is chosen first and only its rows are hydrated: selecting size and track counts in
    // the ordered query computed them for every album before the sort (0.9 s per page on live).
    const pageIds = (
      await ordered
        .select("album_groups.identity_id as identityId")
        .orderBy("album_groups.identity_id")
        .limit(input.limit)
        .offset(input.offset)
        .execute()
    ).map((row) => row.identityId);
    const countAll = () =>
      Promise.all([
        base.select(({ fn }) => fn.countAll<number>().as("count")).executeTakeFirstOrThrow(),
        filtered.select(({ fn }) => fn.countAll<number>().as("count")).executeTakeFirstOrThrow(),
        incompleteQuery.executeTakeFirstOrThrow(),
        mixedQuery.executeTakeFirstOrThrow(),
        decadeQuery.execute(),
      ]);
    const counted = await (options.summary ? options.summary(countAll) : countAll());
    const [allCount, filteredCount, incomplete, mixedTotal, decades] = counted;
    const hydrated = pageIds.length === 0 ? [] : await base
        .where("album_groups.identity_id", "in", pageIds)
        .select([
          "album_groups.identity_id as identityId",
          "album_groups.title as title",
          "artists.name as artistName",
          // OM013: bulk follow sends the artist the list showed, so a stale change is refused.
          "album_groups.artist_identity_id as artistId",
          "album_groups.release_year as releaseYear",
          "album_groups.album_type as albumType",
          "album_groups.monitored as monitored",
          "artists.monitored as artistMonitored",
          size.as("sizeBytes"),
          "media_identities.created_at as addedAt",
          counts.tracks.as("trackCount"),
          counts.present.as("presentTrackCount"),
        ])
        .execute();
    const byId = new Map(hydrated.map((row) => [row.identityId, row]));
    const rows = pageIds.flatMap((id) => {
      const row = byId.get(id);
      return row ? [row] : [];
    });
    return {
      albums: rows.map(({ artistMonitored, ...row }) => ({
        ...row,
        trackCount: Number(row.trackCount),
        presentTrackCount: Number(row.presentTrackCount),
        sizeBytes: row.sizeBytes === null ? null : Number(row.sizeBytes),
        monitoring: musicAlbumMonitoring(row.monitored, artistMonitored),
        monitored: row.monitored === 1,
      })),
      total: Number(allCount.count),
      filteredTotal: Number(filteredCount.count),
      incompleteTotal: Number(incomplete.count),
      mixedTotal: Number(mixedTotal.count),
      decadeCounts: decades
        .map((row) => ({ decade: Number(row.decade), count: Number(row.count) }))
        .sort((a, b) => a.decade - b.decade),
      offset: input.offset,
      limit: input.limit,
    };
  }

  async createArtist(input: {
    name: string;
    sortName?: string;
    monitored?: boolean;
  }): Promise<string> {
    const identityId = await this.#identities.create("artist");
    await this.db
      .insertInto("artists")
      .values({
        identity_id: identityId,
        name: input.name,
        sort_name: input.sortName ?? input.name.toLowerCase(),
        monitored: input.monitored === false ? 0 : 1,
        added_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    return identityId;
  }

  async addAlbum(
    artistIdentityId: string,
    input: {
      title: string;
      releaseYear?: number;
      albumType?: "album" | "ep" | "single" | "compilation" | "live";
      editionName?: string | null;
      discCount?: number;
      externalReleaseId?: string;
      tracks: {
        disc: number;
        track: number;
        title: string;
        recordingId?: string;
        durationSeconds?: number;
      }[];
    }
  ): Promise<{ albumId: string; editionId: string; trackIds: string[] }> {
    const albumId = await this.#identities.create("album");
    await this.db
      .insertInto("album_groups")
      .values({
        identity_id: albumId,
        artist_identity_id: artistIdentityId,
        title: input.title,
        release_year: input.releaseYear ?? null,
        album_type: input.albumType ?? "album",
        monitored: 1,
      })
      .execute();
    const editionId = randomUUID();
    await this.db
      .insertInto("album_editions")
      .values({
        id: editionId,
        album_group_identity_id: albumId,
        name: input.editionName ?? null,
        is_default: 1,
        disc_count: input.discCount ?? Math.max(1, ...input.tracks.map((t) => t.disc)),
        external_release_id: input.externalReleaseId ?? null,
      })
      .execute();
    const trackIds: string[] = [];
    for (const track of input.tracks) {
      const id = randomUUID();
      trackIds.push(id);
      await this.db
        .insertInto("tracks")
        .values({
          id,
          album_edition_id: editionId,
          disc_number: track.disc,
          track_number: track.track,
          title: track.title,
          recording_external_id: track.recordingId ?? null,
          duration_seconds: canonicalTrackDurationSeconds(track.durationSeconds),
          monitored: 1,
        })
        .execute();
    }
    return { albumId, editionId, trackIds };
  }

  async getArtist(identityId: string): Promise<{
    identityId: string;
    name: string;
    sortName: string;
    monitored: boolean;
    monitoring: MusicArtistMonitoring | null;
    addedAt: string;
  } | null> {
    const r = await this.db
      .selectFrom("artists")
      .selectAll()
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    return r
      ? {
          identityId: r.identity_id,
          name: r.name,
          sortName: r.sort_name,
          monitored: r.monitored === 1,
          monitoring: musicArtistMonitoring(r.monitored),
          addedAt: r.added_at,
        }
      : null;
  }

  async setArtistMonitored(identityId: string, monitored: boolean): Promise<void> {
    await this.db
      .updateTable("artists")
      .set({ monitored: monitored ? 1 : 0, updated_at: nowIso() })
      .where("identity_id", "=", identityId)
      .execute();
  }

  async setAlbumMonitored(albumIdentityId: string, monitored: boolean): Promise<void> {
    await this.db
      .updateTable("album_groups")
      .set({ monitored: monitored ? 1 : 0 })
      .where("identity_id", "=", albumIdentityId)
      .execute();
  }

  /** An artist's albums with track/file counts — the artist detail view. */
  async listAlbumsForArtist(artistIdentityId: string): Promise<
    {
      identityId: string;
      title: string;
      releaseYear: number | null;
      firstReleaseDate: string | null;
      albumType: string;
      monitored: boolean;
      monitoring: MusicAlbumMonitoring | null;
      trackCount: number;
      fileCount: number;
      defaultTrackCount: number;
      presentDefaultTrackCount: number;
      /** OM011: default edition's playing time; null when any track length is unknown. */
      durationSeconds: number | null;
      /** OM011: default edition's disc count; null without an edition. */
      discCount: number | null;
    }[]
  > {
    const presence = musicAlbumTrackCountsSql("album_groups.identity_id");
    const albums = await this.db
      .selectFrom("album_groups")
      .leftJoin("artists", "artists.identity_id", "album_groups.artist_identity_id")
      .select([
        "album_groups.identity_id",
        "album_groups.title",
        "album_groups.release_year",
        "album_groups.album_type",
        "album_groups.monitored",
        sql<string | null>`case when length(album_groups.first_release_date) <= 10
          then album_groups.first_release_date else null end`.as("firstReleaseDate"),
      ])
      .select("artists.monitored as artistMonitored")
      .select([presence.tracks.as("defaultTrackCount"), presence.present.as("presentDefaultTrackCount")])
      .where("album_groups.artist_identity_id", "=", artistIdentityId)
      .execute();
    if (albums.length === 0) return [];
    const editions = await this.db
      .selectFrom("album_editions")
      .select(["id", "album_group_identity_id", "is_default", "disc_count"])
      .where(
        "album_group_identity_id",
        "in",
        albums.map((a) => a.identity_id)
      )
      .execute();
    const editionToAlbum = new Map(editions.map((e) => [e.id, e.album_group_identity_id]));
    // OM011: the same default-edition choice as musicAlbumTrackCountsSql (default first, then id).
    const defaultEdition = new Map<string, { id: string; discCount: number }>();
    for (const e of [...editions].sort((x, y) => y.is_default - x.is_default || x.id.localeCompare(y.id)))
      if (!defaultEdition.has(e.album_group_identity_id))
        defaultEdition.set(e.album_group_identity_id, { id: e.id, discCount: e.disc_count });
    const tracks = editions.length
      ? await this.db
          .selectFrom("tracks")
          .leftJoin("track_file_mappings", "track_file_mappings.track_id", "tracks.id")
          .select([
            "tracks.id",
            "tracks.album_edition_id",
            "tracks.duration_seconds",
            "track_file_mappings.file_asset_id",
          ])
          .where(
            "tracks.album_edition_id",
            "in",
            editions.map((e) => e.id)
          )
          .execute()
      : [];
    const counts = new Map<string, { tracks: Set<string>; files: Set<string> }>();
    const durations = new Map<string, Map<string, number | null>>();
    for (const t of tracks) {
      const perEdition = durations.get(t.album_edition_id) ?? new Map<string, number | null>();
      perEdition.set(t.id, t.duration_seconds);
      durations.set(t.album_edition_id, perEdition);
    }
    const editionDuration = (editionId: string | undefined): number | null => {
      const perTrack = editionId ? durations.get(editionId) : undefined;
      if (!perTrack || perTrack.size === 0) return null;
      let total = 0;
      for (const seconds of perTrack.values()) {
        if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;
        total += seconds;
      }
      return Math.round(total);
    };
    for (const t of tracks) {
      const albumId = editionToAlbum.get(t.album_edition_id);
      if (!albumId) continue;
      const c = counts.get(albumId) ?? { tracks: new Set<string>(), files: new Set<string>() };
      c.tracks.add(t.id);
      if (t.file_asset_id) c.files.add(t.id);
      counts.set(albumId, c);
    }
    return albums
      .map((a) => ({
        identityId: a.identity_id,
        title: a.title,
        releaseYear: a.release_year,
        firstReleaseDate:
          isPartialCalendarDate(a.firstReleaseDate) &&
          Number(a.firstReleaseDate.slice(0, 4)) === a.release_year
            ? a.firstReleaseDate
            : null,
        albumType: a.album_type,
        monitored: a.monitored === 1,
        monitoring: musicAlbumMonitoring(a.monitored, a.artistMonitored),
        trackCount: counts.get(a.identity_id)?.tracks.size ?? 0,
        fileCount: counts.get(a.identity_id)?.files.size ?? 0,
        defaultTrackCount: Number(a.defaultTrackCount),
        presentDefaultTrackCount: Number(a.presentDefaultTrackCount),
        durationSeconds: editionDuration(defaultEdition.get(a.identity_id)?.id),
        discCount: defaultEdition.get(a.identity_id)?.discCount ?? null,
      }))
      .sort(
        (x, y) => (y.releaseYear ?? 0) - (x.releaseYear ?? 0) || x.title.localeCompare(y.title)
      );
  }

  async defaultEditionId(albumIdentityId: string): Promise<string | null> {
    const e = await this.db
      .selectFrom("album_editions")
      .select("id")
      .where("album_group_identity_id", "=", albumIdentityId)
      .orderBy("is_default", "desc")
      .executeTakeFirst();
    return e?.id ?? null;
  }

  /** Fills an edition's track list once (a later resolve never duplicates). */
  async addTracks(
    editionId: string,
    tracks: {
      disc: number;
      track: number;
      title: string;
      recordingId?: string | null;
      durationSeconds?: number | null;
    }[],
    options: {
      discCount?: number;
      externalReleaseId?: string | null;
      artistCredits?: MusicEditionCredits | null;
    } = {}
  ): Promise<{ inserted: number }> {
    return withMusicEditionWrite(this.db, editionId, (trx) =>
      new MusicRepository(trx).#addTracks(editionId, tracks, options)
    );
  }

  async #addTracks(
    editionId: string,
    tracks: Parameters<MusicRepository["addTracks"]>[1],
    options: NonNullable<Parameters<MusicRepository["addTracks"]>[2]>
  ): Promise<{ inserted: number }> {
    const existing = await this.db
      .selectFrom("tracks")
      .select("id")
      .where("album_edition_id", "=", editionId)
      .executeTakeFirst();
    if (existing) return { inserted: 0 };
    const credits =
      options.artistCredits == null ? null : musicEditionCreditsSchema.parse(options.artistCredits);
    const byPosition = new Map(tracks.map((track) => [`${track.disc}:${track.track}`, track]));
    if (
      credits &&
      (credits.releaseMbid !== options.externalReleaseId?.toLowerCase() ||
        credits.tracks.length !== tracks.length ||
        byPosition.size !== tracks.length ||
        credits.tracks.some((credit) => {
          const track = byPosition.get(`${credit.disc}:${credit.track}`);
          return (
            !track ||
            track.title !== credit.title ||
            (track.recordingId?.toLowerCase() ?? null) !== credit.recordingId
          );
        }))
    )
      throw new MusicEditionWriteError(
        "Edition artist credits do not match the exact release track list"
      );
    if (credits) {
      const groups = await this.db
        .selectFrom("album_editions as edition")
        .innerJoin(
          "external_aliases as alias",
          "alias.identity_id",
          "edition.album_group_identity_id"
        )
        .select(
          sql<
            string | null
          >`case when ${isPostgresDb(this.db) ? sql`octet_length(alias.value)` : sql`length(cast(alias.value as blob))`} <= 36 then alias.value else null end`.as(
            "value"
          )
        )
        .where("edition.id", "=", editionId)
        .where("alias.provider", "=", "musicbrainz")
        .where("alias.namespace", "=", "album")
        .limit(2)
        .execute();
      if (
        groups.length !== 1 ||
        typeof groups[0]?.value !== "string" ||
        groups[0].value.toLowerCase() !== credits.releaseGroupMbid
      )
        throw new MusicEditionWriteError(
          "Edition artist credits do not match the current release group"
        );
    }
    for (const track of tracks) {
      await this.db
        .insertInto("tracks")
        .values({
          id: randomUUID(),
          album_edition_id: editionId,
          disc_number: track.disc,
          track_number: track.track,
          title: track.title,
          recording_external_id: track.recordingId ?? null,
          duration_seconds: canonicalTrackDurationSeconds(track.durationSeconds),
          monitored: 1,
        })
        .execute();
    }
    const set: Record<string, unknown> = {};
    set.artist_credits = credits === null ? null : JSON.stringify(credits);
    if (options.discCount) set.disc_count = options.discCount;
    if (options.externalReleaseId !== undefined)
      set.external_release_id = options.externalReleaseId;
    if (Object.keys(set).length)
      await this.db
        .updateTable("album_editions")
        .set(set as never)
        .where("id", "=", editionId)
        .execute();
    return { inserted: tracks.length };
  }

  /**
   * Replaces an edition's track list with the chosen release's (master TODO 096). Refuses when any
   * track already has a file mapped: a matched file is truth, and a different edition must be
   * reconciled through the workbench, never by silently dropping the mapping.
   */
  async replaceEditionTracks(
    editionId: string,
    tracks: {
      disc: number;
      track: number;
      title: string;
      recordingId?: string | null;
      durationSeconds?: number | null;
    }[],
    options: {
      discCount?: number;
      externalReleaseId?: string | null;
      name?: string | null;
      artistCredits?: MusicEditionCredits | null;
    } = {}
  ): Promise<{ replaced: boolean; reason: string | null; tracks: number }> {
    return withMusicEditionWrite(this.db, editionId, (trx) =>
      new MusicRepository(trx).#replaceEditionTracks(editionId, tracks, options)
    );
  }

  async #replaceEditionTracks(
    editionId: string,
    tracks: Parameters<MusicRepository["replaceEditionTracks"]>[1],
    options: NonNullable<Parameters<MusicRepository["replaceEditionTracks"]>[2]>
  ): Promise<{ replaced: boolean; reason: string | null; tracks: number }> {
    const pending = await this.db
      .selectFrom("music_import_fulfillments")
      .select("plan_id")
      .where("edition_id", "=", editionId)
      .where("status", "=", "pending")
      .executeTakeFirst();
    if (pending)
      throw new MusicEditionWriteError(
        "Music import is pending; complete or review its journal before replacing tracks."
      );
    const existing = await this.db
      .selectFrom("tracks")
      .select("id")
      .where("album_edition_id", "=", editionId)
      .execute();
    if (existing.length > 0) {
      const mapped = await this.db
        .selectFrom("track_file_mappings")
        .select("track_id")
        .where(
          "track_id",
          "in",
          existing.map((t) => t.id)
        )
        .executeTakeFirst();
      if (mapped)
        return {
          replaced: false,
          reason:
            "tracks of this edition already have files; reconcile through the workbench instead",
          tracks: existing.length,
        };
      await this.db.deleteFrom("tracks").where("album_edition_id", "=", editionId).execute();
    }
    const result = await this.#addTracks(editionId, tracks, options);
    const set: Record<string, unknown> = {};
    if (options.name !== undefined) set.name = options.name;
    if (Object.keys(set).length)
      await this.db
        .updateTable("album_editions")
        .set(set as never)
        .where("id", "=", editionId)
        .execute();
    return { replaced: true, reason: null, tracks: result.inserted };
  }

  /** One physical file can back multiple recordings (linked recordings scenario). */
  async mapFileToTracks(fileAssetId: string, trackIds: string[]): Promise<void> {
    if (trackIds.length === 0) return;
    await withMusicFileWrite(this.db, fileAssetId, async (trx) => {
      const rename = await trx
        .selectFrom("rename_operations")
        .select("plan_id")
        .where("active_file_asset_id", "=", fileAssetId)
        .executeTakeFirst();
      if (rename) {
        const existing = await trx
          .selectFrom("track_file_mappings")
          .select("track_id")
          .where("file_asset_id", "=", fileAssetId)
          .where("track_id", "in", trackIds)
          .execute();
        if (new Set(existing.map((row) => row.track_id)).size !== new Set(trackIds).size)
          throw new MusicFileWriteError(
            "Finish or cancel the active rename before changing Music mappings."
          );
      }
      const anchor = await trx
        .selectFrom("music_file_assignments")
        .selectAll()
        .where("file_asset_id", "=", fileAssetId)
        .executeTakeFirst();
      if (anchor) {
        const existing = await trx
          .selectFrom("track_file_mappings as m")
          .innerJoin("tracks as t", "t.id", "m.track_id")
          .innerJoin("album_editions as e", "e.id", "t.album_edition_id")
          .select("m.track_id")
          .where("m.file_asset_id", "=", fileAssetId)
          .where("m.track_id", "in", trackIds)
          .where("e.id", "=", anchor.edition_id)
          .where("e.album_group_identity_id", "=", anchor.album_identity_id)
          .execute();
        if (new Set(existing.map((row) => row.track_id)).size !== new Set(trackIds).size)
          throw new MusicFileWriteError(
            "Music file assignments were reviewed; new links require explicit review."
          );
        return;
      }
      if (rename) return;
      await trx
        .insertInto("track_file_mappings")
        .values(trackIds.map((trackId) => ({ track_id: trackId, file_asset_id: fileAssetId })))
        .execute();
    });
  }

  async setTrackMonitored(trackId: string, monitored: boolean): Promise<void> {
    await this.db
      .updateTable("tracks")
      .set({ monitored: monitored ? 1 : 0 })
      .where("id", "=", trackId)
      .execute();
  }

  /** Removes ONE track's mapping. The physical file and any other tracks' mappings survive. */
  async unmapTrack(trackId: string): Promise<void> {
    const edit = async (trx: Db) => {
      const track = await trx
        .selectFrom("tracks")
        .select("album_edition_id")
        .where("id", "=", trackId)
        .executeTakeFirst();
      if (!track) return;
      const links = await trx
        .selectFrom("track_file_mappings")
        .select("file_asset_id")
        .where("track_id", "=", trackId)
        .orderBy("file_asset_id")
        .limit(501)
        .execute();
      if (links.length > 500)
        throw new MusicFileWriteError(
          "Complete Music mapping evidence is required before detaching."
        );
      const ids = links.map((link) => link.file_asset_id);
      const lock = async (index: number): Promise<void> => {
        if (index < ids.length) return withMusicFileWrite(trx, ids[index]!, () => lock(index + 1));
        await withMusicEditionWrite(trx, track.album_edition_id, async (admitted) => {
          const current = await admitted
            .selectFrom("track_file_mappings")
            .select("file_asset_id")
            .where("track_id", "=", trackId)
            .orderBy("file_asset_id")
            .limit(501)
            .execute();
          if (JSON.stringify(current) !== JSON.stringify(links))
            throw new MusicFileWriteError("Music mappings changed; retry the complete detach.");
          if (
            ids.length &&
            (await admitted
              .selectFrom("rename_operations")
              .select("plan_id")
              .where("active_file_asset_id", "in", ids)
              .limit(1)
              .executeTakeFirst())
          )
            throw new MusicFileWriteError(
              "Finish or cancel the active rename before changing Music mappings."
            );
          await admitted
            .deleteFrom("track_file_mappings")
            .where("track_id", "=", trackId)
            .execute();
        });
      };
      await lock(0);
    };
    await (this.db.isTransaction ? edit(this.db) : this.db.transaction().execute(edit));
  }

  async getAlbum(albumIdentityId: string): Promise<AlbumAggregate | null> {
    const album = await this.db
      .selectFrom("album_groups")
      .selectAll()
      .where("identity_id", "=", albumIdentityId)
      .executeTakeFirst();
    if (!album) return null;
    const editions = await this.db
      .selectFrom("album_editions")
      .select([
        "id",
        "album_group_identity_id",
        "name",
        "is_default",
        "disc_count",
        "external_release_id",
      ])
      .where("album_group_identity_id", "=", albumIdentityId)
      .execute();
    const tracks = await this.db
      .selectFrom("tracks")
      .selectAll()
      .where("album_edition_id", "in", editions.length ? editions.map((e) => e.id) : [""])
      .orderBy("disc_number")
      .orderBy("track_number")
      .execute();
    const mappings = await this.db
      .selectFrom("track_file_mappings")
      .innerJoin("file_assets", "file_assets.id", "track_file_mappings.file_asset_id")
      .select(["track_file_mappings.track_id"])
      .selectAll("file_assets")
      .where("track_file_mappings.track_id", "in", tracks.length ? tracks.map((t) => t.id) : [""])
      .execute();

    const toView = (t: TracksTable): TrackView & { files: FileAssetsTable[] } => ({
      id: t.id,
      discNumber: t.disc_number,
      trackNumber: t.track_number,
      title: t.title,
      monitored: t.monitored === 1,
      recordingExternalId: t.recording_external_id,
      files: mappings
        .filter((m) => m.track_id === t.id)
        .map(({ track_id: _omit, ...asset }) => asset as FileAssetsTable),
    });

    return {
      identityId: album.identity_id,
      artistIdentityId: album.artist_identity_id,
      title: album.title,
      releaseYear: album.release_year,
      albumType: album.album_type,
      monitored: album.monitored === 1,
      editions: editions.map((e) => ({
        id: e.id,
        name: e.name,
        isDefault: e.is_default === 1,
        discCount: e.disc_count,
        tracks: tracks.filter((t) => t.album_edition_id === e.id).map(toView),
      })),
    };
  }
}

/** Optional fingerprint capability seam (Chromaprint/AcoustID-class). NEVER mandatory. */
export interface FingerprintProvider {
  readonly key: string;
  fingerprint(filePath: string): Promise<string>;
  lookup(
    fingerprint: string,
    durationSeconds: number
  ): Promise<{ recordingId: string; score: number }[]>;
}
