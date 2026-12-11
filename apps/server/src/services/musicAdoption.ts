import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AppError, ErrorCode, isPartialCalendarDate } from "@mediarr/contracts";
import { z } from "zod";
import { nowIso, sql, type Db } from "@mediarr/database";
import { IdentityRepository, MetadataRepository, MusicRepository } from "@mediarr/domain";
import { JobEngine } from "@mediarr/jobs";
import { artistSortNameUpdateSchema } from "./musicArtistSortName.js";

const musicAdoptionDisplayText = z.string().min(1).max(1000).refine(
  (text) => !!text.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(text),
  "Name must contain valid display text"
);

const artistSortName = artistSortNameUpdateSchema.shape.expectedSortName;
export const musicAdoptionArtistMetadataSchema = z
  .object({
    name: musicAdoptionDisplayText,
    sortName: artistSortName.optional(),
  })
  .refine(
    (artist) => artistSortName.safeParse(artist.sortName ?? artist.name.toLowerCase()).success,
    "Derived sort name must remain reviewable"
  );

export const musicAdoptionMetadataSchema = z
  .object({
    title: musicAdoptionDisplayText,
    year: z.number().int().min(1).max(9999).nullable().optional(),
    firstReleaseDate: z.string().max(10).refine(isPartialCalendarDate).nullable().optional(),
  })
  .refine(
    (group) =>
      group.firstReleaseDate == null ||
      group.year === undefined ||
      group.year === Number(group.firstReleaseDate.slice(0, 4)),
    "First release date and year must agree"
  );

export interface MusicBrainzAdoptionInput {
  mbid: string;
  name: string;
  sortName?: string;
  monitored: boolean;
  releaseGroups: {
    mbid: string;
    title: string;
    albumType: "album" | "ep" | "single" | "compilation" | "live";
    year?: number | null;
    firstReleaseDate?: string | null;
    monitored: boolean;
    primaryType?: string | null;
    secondaryTypes?: string[];
  }[];
}

/** One atomic adoption batch, including durable enrichment intent. Never starts acquisition. */
export async function adoptMusicBrainz(
  db: Db,
  input: MusicBrainzAdoptionInput,
  correlationId: string,
  options: {
    dateEvidence?: ReadonlyMap<string, { fetchedAt: string; confidence: number }>;
  } = {}
): Promise<{
  artistId: string;
  created: boolean;
  albums: { albumId: string; mbid: string; status: "added" | "exists" }[];
  /** Distinct active track-resolution intents ensured by this request (including existing jobs). */
  trackJobs: number;
}> {
  if (!musicAdoptionArtistMetadataSchema.safeParse(input).success)
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.review_a_valid_artist_name_7fe03e0480"),
      400
    );
  for (const group of input.releaseGroups)
    if (!musicAdoptionMetadataSchema.safeParse(group).success)
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.review_a_valid_album_title_f0162c4443"),
        400
      );
  const apply = async (trx: Db) => {
    const key = "music.identity.adoption";
    await trx
      .insertInto("app_settings")
      .values({ key, value: "1", updated_at: nowIso() })
      .onConflict((oc) => oc.column("key").doNothing())
      .execute();
    await trx
      .updateTable("app_settings")
      .set({ value: sql.ref("value") })
      .where("key", "=", key)
      .execute();
    const identities = new IdentityRepository(trx);
    const music = new MusicRepository(trx);
    const metadata = new MetadataRepository(trx);
    const engine = new JobEngine(trx);
    const uniqueHolder = async (namespace: "artist" | "album", mbid: string) => {
      const aliases = await trx
        .selectFrom("external_aliases")
        .select("identity_id")
        .where("provider", "=", "musicbrainz")
        .where("namespace", "=", namespace)
        .where(sql<string>`lower(value)`, "=", mbid.toLowerCase())
        .execute();
      const holders = [...new Set(aliases.map((alias) => alias.identity_id))];
      if (holders.length > 1)
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.musicbrainz_has_ambiguous_library_identities_b5ac03b442", { apiValue0: `${namespace}`, apiValue1: `${mbid}` }),
          409
        );
      return holders[0] ?? null;
    };
    const artistMbid = input.mbid.toLowerCase();
    let artistId = await uniqueHolder("artist", artistMbid);
    const created = artistId === null;
    if (artistId === null) {
      artistId = await music.createArtist({
        name: input.name,
        ...(input.sortName ? { sortName: input.sortName } : {}),
        monitored: input.monitored,
      });
      await identities.setExternalAlias(artistId, {
        provider: "musicbrainz",
        namespace: "artist",
        value: artistMbid,
      });
    } else if (
      !(await trx
        .selectFrom("artists")
        .select("identity_id")
        .where("identity_id", "=", artistId)
        .executeTakeFirst())
    ) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.musicbrainz_artist_alias_does_not_53ff6a10ac"),
        409
      );
    }
    const albums: { albumId: string; mbid: string; status: "added" | "exists" }[] = [];
    const trackJobs = new Set<string>();
    for (const submitted of input.releaseGroups) {
      const group = { ...submitted, mbid: submitted.mbid.toLowerCase() };
      let albumId = await uniqueHolder("album", group.mbid);
      const added = albumId === null;
      if (albumId === null) {
        const year =
          group.year ??
          (group.firstReleaseDate ? Number(group.firstReleaseDate.slice(0, 4)) : null);
        ({ albumId } = await music.addAlbum(artistId, {
          title: group.title,
          albumType: group.albumType,
          ...(year != null ? { releaseYear: year } : {}),
          tracks: [],
        }));
        if (!group.monitored) await music.setAlbumMonitored(albumId, false);
        await identities.setExternalAlias(albumId, {
          provider: "musicbrainz",
          namespace: "album",
          value: group.mbid,
        });
        const source = { provider: "musicbrainz", sourceId: group.mbid };
        if (year !== null || group.firstReleaseDate != null)
          await metadata.setAlbumDateFields(
            albumId,
            {
              ...(year !== null ? { year } : {}),
              ...(group.firstReleaseDate != null
                ? { firstReleaseDate: group.firstReleaseDate }
                : {}),
            },
            { ...source, ...options.dateEvidence?.get(group.mbid) }
          );
        if (group.primaryType !== undefined)
          await metadata.setField(albumId, "primaryType", group.primaryType, source);
        if (group.secondaryTypes !== undefined)
          await metadata.setField(albumId, "secondaryTypes", group.secondaryTypes, source);
      } else if (
        !(await trx
          .selectFrom("album_groups")
          .select("identity_id")
          .where("identity_id", "=", albumId)
          .executeTakeFirst())
      ) {
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.musicbrainz_album_alias_does_not_5e729ae702"),
          409
        );
      }
      albums.push({ albumId, mbid: group.mbid, status: added ? "added" : "exists" });
      const track = await trx
        .selectFrom("tracks")
        .innerJoin("album_editions", "album_editions.id", "tracks.album_edition_id")
        .select("tracks.id")
        .where("album_editions.album_group_identity_id", "=", albumId)
        .executeTakeFirst();
      if (!track)
        trackJobs.add(
          await engine.enqueue(
            "music.resolve-tracks",
            { albumId, releaseGroupMbid: group.mbid },
            {
              idempotencyKey: `music.resolve-tracks:${albumId}`,
              correlationId,
              resourceRef: `album:${albumId}`,
              workload: "enrichment",
              maxAttempts: 5,
            }
          )
        );
    }
    return { artistId, created, albums, trackJobs: trackJobs.size };
  };
  return db.isTransaction ? apply(db) : db.transaction().execute(apply);
}
