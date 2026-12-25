import { nowIso, sql, type Db } from "@mediarr/database";
import { JobEngine } from "@mediarr/jobs";
import { z } from "zod";
import { adoptMusicBrainz, type MusicBrainzAdoptionInput } from "./musicAdoption.js";

/**
 * Lidarr "Monitor new items" for Mediarr: a followed artist gets each NEW MusicBrainz release
 * group of an allowed type added as a monitored album. "New" means absent from the previous
 * complete catalog scan, and that scan must itself have finished after the follow began, so
 * following an artist never pulls in its back catalogue. Adding an album never starts a search
 * by itself; the normal wanted/search flow picks up monitored albums.
 */

export const MUSIC_FOLLOW_TYPES_KEY = "music.follow.releaseTypes";
/** MusicBrainz primary types an operator may allow. */
export const MUSIC_PRIMARY_TYPES = ["Album", "EP", "Single", "Broadcast", "Other"] as const;
/** MusicBrainz secondary types; a group with any secondary type not allowed is skipped. */
export const MUSIC_SECONDARY_TYPES = [
  "Compilation",
  "Soundtrack",
  "Spokenword",
  "Interview",
  "Audiobook",
  "Audio drama",
  "Live",
  "Remix",
  "DJ-mix",
  "Mixtape/Street",
  "Demo",
  "Field recording",
] as const;

export const musicFollowTypesSchema = z
  .object({
    primary: z.array(z.enum(MUSIC_PRIMARY_TYPES)).max(MUSIC_PRIMARY_TYPES.length),
    secondary: z.array(z.enum(MUSIC_SECONDARY_TYPES)).max(MUSIC_SECONDARY_TYPES.length),
  })
  .strict();
export type MusicFollowTypes = z.infer<typeof musicFollowTypesSchema>;
/** Studio albums and EPs only, until an operator or a reviewed Lidarr migration says otherwise. */
export const DEFAULT_MUSIC_FOLLOW_TYPES: MusicFollowTypes = { primary: ["Album", "EP"], secondary: [] };

/** Bounded so one scan of a busy artist cannot flood the library or the job queue. */
export const MUSIC_FOLLOW_MAX_NEW = 25;
const SWEEP_BATCH = 25;
const RESCAN_AFTER_MS = 24 * 60 * 60 * 1000;

export async function readMusicFollowTypes(db: Db): Promise<MusicFollowTypes> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", MUSIC_FOLLOW_TYPES_KEY)
    .executeTakeFirst();
  if (!row) return DEFAULT_MUSIC_FOLLOW_TYPES;
  try {
    const parsed = musicFollowTypesSchema.safeParse(JSON.parse(row.value));
    // An unreadable policy adds nothing rather than guessing.
    return parsed.success ? parsed.data : { primary: [], secondary: [] };
  } catch {
    return { primary: [], secondary: [] };
  }
}

export function allowedByFollowTypes(
  types: MusicFollowTypes,
  group: { primaryType: string | null; secondaryTypes: string[] }
): boolean {
  if (!group.primaryType || !(types.primary as string[]).includes(group.primaryType)) return false;
  return group.secondaryTypes.every((type) => (types.secondary as string[]).includes(type));
}

export async function isArtistFollowed(db: Db, artistId: string): Promise<boolean> {
  return !!(await db
    .selectFrom("music_artist_follows")
    .select("artist_identity_id")
    .where("artist_identity_id", "=", artistId)
    .executeTakeFirst());
}

export async function setArtistFollowed(db: Db, artistId: string, followed: boolean): Promise<void> {
  if (!followed) {
    await db.deleteFrom("music_artist_follows").where("artist_identity_id", "=", artistId).execute();
    return;
  }
  const now = nowIso();
  await db
    .insertInto("music_artist_follows")
    .values({ artist_identity_id: artistId, created_at: now, updated_at: now })
    .onConflict((oc) => oc.column("artist_identity_id").doNothing())
    .execute();
}

const groupSchema = z
  .object({
    mbid: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
    title: z.string().min(1).max(1000),
    albumType: z.enum(["album", "ep", "single", "compilation", "live"]),
    primaryType: z.string().max(100).nullable(),
    secondaryTypes: z.array(z.string().max(100)).max(20),
    year: z.number().int().min(1).max(9999).nullable(),
    firstReleaseDate: z.string().max(10).nullable(),
  })
  .strict();
export const musicFollowAdoptPayloadSchema = z
  .object({
    artistId: z.string().uuid(),
    // Older queued jobs lack this evidence. Parse them so the worker can retire them safely.
    artistMbid: groupSchema.shape.mbid.optional(),
    followedSince: z.string().min(1).optional(),
    releaseGroups: z.array(groupSchema).min(1).max(MUSIC_FOLLOW_MAX_NEW),
  })
  .strict();

/** Repeated when the job runs: the policy and the library can change while a job waits. */
async function eligibleGroups(tx: Db, artistId: string, groups: z.infer<typeof groupSchema>[]) {
  const types = await readMusicFollowTypes(tx);
  const titles = await tx
    .selectFrom("album_groups")
    .select("title")
    .where("artist_identity_id", "=", artistId)
    .execute();
  const known = new Set(titles.map((row) => row.title.trim().toLowerCase()));
  const eligible: typeof groups = [];
  // One bounded alias lookup per page, including releases known by a different title.
  if (!groups.length) return eligible;
  const held = await tx.selectFrom("external_aliases")
    .select("value")
    .where("provider", "=", "musicbrainz")
    .where("namespace", "=", "album")
    .where(sql<string>`lower(value)`, "in", groups.map(group => group.mbid))
    .execute();
  const linked = new Set(held.map(row => row.value.toLowerCase()));
  for (const group of groups) {
    const title = group.title.trim().toLowerCase();
    if (!allowedByFollowTypes(types, group) || known.has(title) || linked.has(group.mbid)) continue;
    eligible.push(group);
    known.add(title);
    if (eligible.length >= MUSIC_FOLLOW_MAX_NEW) break;
  }
  return eligible;
}

/**
 * Called inside the catalog transaction that completes `generationId`. Compares it with the
 * previous complete scan and queues one adoption job for the new, allowed groups.
 */
export async function queueFollowedReleases(
  tx: Db,
  artistId: string,
  previousGenerationId: string | null,
  generationId: string
): Promise<{ queued: number } | null> {
  if (!previousGenerationId || previousGenerationId === generationId) return null;
  const follow = await tx
    .selectFrom("music_artist_follows")
    .select("created_at")
    .where("artist_identity_id", "=", artistId)
    .executeTakeFirst();
  if (!follow) return null;
  // A relinked artist needs its own baseline. Never compare two different artists' catalogues.
  const previous = await tx
    .selectFrom("music_catalog_generations as p")
    .innerJoin("music_catalog_generations as g", (join) =>
      join.onRef("g.artist_identity_id", "=", "p.artist_identity_id").onRef("g.artist_mbid", "=", "p.artist_mbid")
    )
    .select("p.artist_mbid")
    .where("p.id", "=", previousGenerationId)
    .where("p.artist_identity_id", "=", artistId)
    .where("p.status", "=", "complete")
    .where("p.completed_at", ">=", follow.created_at)
    .where("g.id", "=", generationId)
    .where("g.status", "=", "complete")
    .executeTakeFirst();
  if (!previous) return null;
  const freshQuery = tx
    .selectFrom("music_catalog_entries as e")
    .select([
      "e.release_group_mbid",
      "e.title",
      "e.album_type",
      "e.primary_type",
      "e.secondary_types",
      "e.release_year",
      "e.first_release_date",
    ])
    .where("e.generation_id", "=", generationId)
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom("music_catalog_entries as p")
            .select(sql<number>`1`.as("one"))
            .where("p.generation_id", "=", previousGenerationId)
            .whereRef("p.release_group_mbid", "=", "e.release_group_mbid")
        )
      )
    )
    .orderBy("e.release_group_mbid")
    .limit(500);
  // A generation can contain 10,000 rows. Limit additions, not how far we look
  // for allowed albums. The previous generation changes after this transaction.
  let cursor: string | undefined;
  let releaseGroups: z.infer<typeof groupSchema>[] = [];
  while (releaseGroups.length < MUSIC_FOLLOW_MAX_NEW) {
    const fresh = await (cursor === undefined ? freshQuery :
      freshQuery.where("e.release_group_mbid", ">", cursor)).execute();
    if (!fresh.length) break;
    const candidates: z.infer<typeof groupSchema>[] = [];
    for (const row of fresh) {
      let secondaryTypes: string[];
      try {
        secondaryTypes = z.array(z.string()).parse(JSON.parse(row.secondary_types));
      } catch {
        continue;
      }
      const candidate = {
        mbid: row.release_group_mbid,
        title: row.title,
        albumType: row.album_type,
        primaryType: row.primary_type,
        secondaryTypes,
        year: row.release_year,
        firstReleaseDate: row.first_release_date,
      };
      const parsed = groupSchema.safeParse(candidate);
      if (parsed.success) candidates.push(parsed.data);
    }
    releaseGroups = await eligibleGroups(tx, artistId, [...releaseGroups, ...candidates]);
    if (fresh.length < 500) break;
    cursor = fresh[fresh.length - 1]!.release_group_mbid;
  }
  if (releaseGroups.length === 0) return null;
  await new JobEngine(tx).enqueue(
    "music.follow-adopt",
    { artistId, artistMbid: previous.artist_mbid, followedSince: follow.created_at, releaseGroups },
    {
      idempotencyKey: `music.follow-adopt:${generationId}`,
      resourceRef: `artist:${artistId}`,
      workload: "enrichment",
      maxAttempts: 3,
    }
  );
  return { queued: releaseGroups.length };
}

/** Adds the queued groups as monitored albums of the (existing) followed artist. */
export async function adoptFollowedReleases(db: Db, payload: unknown, correlationId: string) {
  const { artistId, artistMbid, followedSince, releaseGroups } = musicFollowAdoptPayloadSchema.parse(payload);
  if (!artistMbid || !followedSince) return { added: 0, reason: "missing follow evidence" };
  const apply = async (tx: Db) => {
    // Lock just this follow until the monitored albums and track jobs commit. The no-op write
    // also serializes retries without changing the sweep's updated_at timestamp.
    const follow = await tx
      .updateTable("music_artist_follows")
      .set({ created_at: followedSince })
      .where("artist_identity_id", "=", artistId)
      .where("created_at", "=", followedSince)
      .executeTakeFirst();
    if (!Number(follow.numUpdatedRows)) return { added: 0, reason: "artist follow changed" };
    const artist = await tx
      .selectFrom("artists")
      .select("name")
      .where("identity_id", "=", artistId)
      .executeTakeFirst();
    const aliases = await tx
      .selectFrom("external_aliases")
      .select(["identity_id", "value"])
      .where("provider", "=", "musicbrainz")
      .where("namespace", "=", "artist")
      .where((eb) => eb.or([eb("identity_id", "=", artistId), eb(sql<string>`lower(value)`, "=", artistMbid)]))
      .execute();
    if (!artist || !aliases.length || aliases.some((row) => row.identity_id !== artistId || row.value.toLowerCase() !== artistMbid))
      return { added: 0, reason: "artist identity changed" };
    const groups = await eligibleGroups(tx, artistId, releaseGroups);
    if (!groups.length) return { added: 0 };
    const input: MusicBrainzAdoptionInput = {
      mbid: artistMbid,
      name: artist.name,
      monitored: true,
      releaseGroups: groups.map((group) => ({ ...group, monitored: true })),
    };
    const result = await adoptMusicBrainz(tx, input, correlationId);
    // An identity moved during adoption: unwind any writes before a retry rechecks the link.
    if (result.artistId !== artistId) throw new Error("Artist identity changed during follow adoption");
    return { added: result.albums.filter((album) => album.status === "added").length };
  };
  return db.isTransaction ? apply(db) : db.transaction().execute(apply);
}

/** Starts a catalog scan for followed artists whose last scan is older than a day. */
export async function sweepFollowedArtists(
  db: Db,
  start: (artistId: string) => Promise<unknown>
): Promise<{ started: number; failed: number }> {
  const cutoff = new Date(Date.now() - RESCAN_AFTER_MS).toISOString();
  const rows = await db
    .selectFrom("music_artist_follows as f")
    .innerJoin("artists as a", "a.identity_id", "f.artist_identity_id")
    .leftJoin("music_catalogs as c", "c.artist_identity_id", "f.artist_identity_id")
    .leftJoin("music_catalog_generations as g", "g.id", "c.last_generation_id")
    .leftJoin("music_catalog_generations as active", "active.id", "c.active_generation_id")
    .leftJoin("jobs as job", "job.id", "active.job_id")
    .select(["f.artist_identity_id as artistId", "f.updated_at as observedAt", "f.created_at as followedSince"])
    .where("f.updated_at", "<", cutoff)
    // A worker can stop before it clears active_generation_id. The catalog
    // service rechecks the job under lock and retires a stranded generation.
    .where(eb => eb.or([
      eb("job.id", "is", null),
      eb("job.status", "not in", ["queued", "running"]),
    ]))
    .where((eb) => eb.or([eb("g.id", "is", null), eb("g.updated_at", "<", cutoff)]))
    .orderBy("g.updated_at")
    .limit(SWEEP_BATCH)
    .execute();
  let started = 0,
    failed = 0;
  for (const row of rows) {
    // Touched on every attempt, so an artist that cannot be scanned waits a day instead of
    // holding the head of every sweep.
    const claim = await db
      .updateTable("music_artist_follows")
      .set({ updated_at: nowIso() })
      .where("artist_identity_id", "=", row.artistId)
      .where("created_at", "=", row.followedSince)
      .where("updated_at", "=", row.observedAt)
      .executeTakeFirst();
    if (!Number(claim.numUpdatedRows)) continue;
    try {
      await start(row.artistId);
      started++;
    } catch {
      // An artist without one clear MusicBrainz identity stays followed but is skipped.
      failed++;
    }
  }
  return { started, failed };
}
