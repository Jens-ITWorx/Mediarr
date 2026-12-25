import type { AcquireResult, MusicAlbumWantedState } from "@mediarr/acquisition";
import { sql, type Db } from "@mediarr/database";

/**
 * Lidarr's scheduled missing-album search for Mediarr. A bounded sweep picks monitored, released
 * albums whose default edition still has monitored tracks without a file, respecting a per-album
 * cooldown, and enqueues one durable `music.album-acquire` job per album. That job runs a ROUND:
 *
 * 1. indexers first: the shared acquisition pipeline searches, decides and grabs `album:<id>`;
 * 2. Soulseek once: when no acceptable indexer release exists, when no music indexer is
 *    configured, or when the album is still missing six hours after the round's first indexer grab
 *    (stalled download, failed or partial import), the round hands over to `soulseek.acquire`
 *    through the guarded music ingress, which only fills tracks that are still missing.
 *
 * A round ends when the album is no longer missing, or a day after the Soulseek handover, after
 * which a new round starts with indexers again. Every effect goes through the mutation guard: the
 * sweep, the per-album job and both acquisition ingresses re-authorize, so Observe, Shadow and
 * Paused modes search and grab nothing. Tracks already present are never replaced here.
 */
export const MUSIC_WANTED_SWEEP_LIMIT = 10;
export const MUSIC_SOULSEEK_HANDOVER_MS = 6 * 60 * 60 * 1000;
/** cadence while a grab downloads or a delay holds the album */
export const MUSIC_RECHECK_MS = 60 * 60 * 1000;
/** cooldown after a round found nothing anywhere */
export const MUSIC_SEARCH_COOLDOWN_MS = 12 * 60 * 60 * 1000;
/** a Soulseek handover ends the round; the next round starts a day later */
export const MUSIC_ROUND_COOLDOWN_MS = 24 * 60 * 60 * 1000;
/** incomplete searches (an indexer failed) retried before the round gives up on indexers */
export const MUSIC_INCOMPLETE_SEARCHES = 3;

const LIVE_GRAB_STATES = [
  "pending",
  "dispatching",
  "dispatch_unknown",
  "sent",
  "downloading",
  "completed",
  "reconciliation_required",
] as const;

const iso = (date: Date) => date.toISOString();
const later = (now: Date, ms: number) => iso(new Date(now.getTime() + ms));

/** Due albums with a monitored, file-less track in an edition, the artist and album monitored. */
export async function selectMusicWantedAlbums(db: Db, now: Date, limit = MUSIC_WANTED_SWEEP_LIMIT): Promise<string[]> {
  const today = iso(now).slice(0, 10);
  const rows = await db
    .selectFrom("album_groups")
    .innerJoin("artists", "artists.identity_id", "album_groups.artist_identity_id")
    .leftJoin("music_album_acquisitions as round", "round.album_identity_id", "album_groups.identity_id")
    .select("album_groups.identity_id")
    .where("album_groups.monitored", "=", 1)
    .where("artists.monitored", "=", 1)
    .where((eb) => eb.or([eb("round.next_attempt_at", "is", null), eb("round.next_attempt_at", "<=", iso(now))]))
    // released: a (possibly partial) date today or earlier; without a date, a year not in the future
    .where((eb) =>
      eb.or([
        eb.and([
          eb("album_groups.first_release_date", "is not", null),
          eb("album_groups.first_release_date", "<=", today),
        ]),
        eb.and([
          eb("album_groups.first_release_date", "is", null),
          eb.or([
            eb("album_groups.release_year", "is", null),
            eb("album_groups.release_year", "<=", now.getUTCFullYear()),
          ]),
        ]),
      ])
    )
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom("album_editions as edition")
          .innerJoin("tracks as track", "track.album_edition_id", "edition.id")
          .select(sql<number>`1`.as("one"))
          .whereRef("edition.album_group_identity_id", "=", "album_groups.identity_id")
          .where("track.monitored", "=", 1)
          .where(({ not, exists: has, selectFrom: from }) =>
            not(
              has(
                from("track_file_mappings as mapping")
                  .innerJoin("file_assets as file", "file.id", "mapping.file_asset_id")
                  .select(sql<number>`1`.as("one"))
                  .whereRef("mapping.track_id", "=", "track.id")
                  .where("file.missing_since", "is", null)
              )
            )
          )
      )
    )
    .orderBy(sql`coalesce(round.next_attempt_at, '')`)
    .orderBy("album_groups.identity_id")
    .limit(limit)
    .execute();
  return rows.map((row) => row.identity_id);
}

type RoundPatch = Partial<{
  round_started_at: string | null;
  last_searched_at: string | null;
  search_count: number;
  first_grab_at: string | null;
  soulseek_requested_at: string | null;
  next_attempt_at: string | null;
  last_outcome: string | null;
}>;

async function saveRound(db: Db, albumIdentityId: string, now: Date, patch: RoundPatch): Promise<void> {
  const values = { ...patch, updated_at: iso(now) };
  await db
    .insertInto("music_album_acquisitions")
    .values({ album_identity_id: albumIdentityId, ...values })
    .onConflict((oc) => oc.column("album_identity_id").doUpdateSet(values))
    .execute();
}

export interface MusicWantedSweepDeps {
  db: Db;
  now?: () => Date;
  limit?: number;
  authorize: () => Promise<{ allowed: boolean; reason?: string | null }>;
  enqueueAlbum: (albumIdentityId: string) => Promise<unknown>;
}

/** The scheduled sweep: enqueue a bounded batch of due wanted albums; nothing while suppressed. */
export async function sweepMusicWanted(deps: MusicWantedSweepDeps): Promise<{ queued: number; skipped?: string }> {
  const decision = await deps.authorize();
  if (!decision.allowed) return { queued: 0, skipped: decision.reason ?? "music acquisition is suppressed" };
  const now = (deps.now ?? (() => new Date()))();
  const albums = await selectMusicWantedAlbums(deps.db, now, deps.limit ?? MUSIC_WANTED_SWEEP_LIMIT);
  for (const albumIdentityId of albums) {
    // claimed before the job runs: an album whose job never runs waits an hour, never every sweep
    await saveRound(deps.db, albumIdentityId, now, { next_attempt_at: later(now, MUSIC_RECHECK_MS) });
    await deps.enqueueAlbum(albumIdentityId);
  }
  return { queued: albums.length };
}

export interface MusicAlbumStepDeps {
  db: Db;
  now?: () => Date;
  wanted: (albumIdentityId: string) => Promise<MusicAlbumWantedState | null>;
  /** tombstone / acquisition exclusion for the album, as a reason */
  blocked: (resourceRef: string) => Promise<string | null>;
  authorize: () => Promise<{ allowed: boolean; reason?: string | null }>;
  musicIndexersAvailable: () => Promise<boolean>;
  searchIndexers: (resourceRef: string) => Promise<AcquireResult>;
  soulseekConfigured: () => Promise<boolean>;
  /** the guarded music ingress (`soulseek.acquire`), idempotent per album */
  requestSoulseek: (albumIdentityId: string) => Promise<{ enqueued: boolean; reason: string | null }>;
}

export type MusicAlbumStepOutcome =
  | "blocked"
  | "suppressed"
  | "not_wanted"
  | "downloading"
  | "grabbed"
  | "deferred"
  | "soulseek"
  | "soulseek_refused"
  | "no_source";

/** One round step for one album (the `music.album-acquire` job). */
export async function acquireMusicAlbumStep(
  deps: MusicAlbumStepDeps,
  albumIdentityId: string
): Promise<{ outcome: MusicAlbumStepOutcome; reason: string | null; grabId?: string | null }> {
  const now = (deps.now ?? (() => new Date()))();
  const resourceRef = `album:${albumIdentityId}`;
  const done = async (outcome: MusicAlbumStepOutcome, reason: string | null, patch: RoundPatch, grabId?: string | null) => {
    await saveRound(deps.db, albumIdentityId, now, { ...patch, last_outcome: reason ? `${outcome}: ${reason}`.slice(0, 500) : outcome });
    return { outcome, reason, ...(grabId !== undefined ? { grabId } : {}) };
  };
  const exists = await deps.db
    .selectFrom("album_groups")
    .select("identity_id")
    .where("identity_id", "=", albumIdentityId)
    .executeTakeFirst();
  if (!exists) return { outcome: "not_wanted", reason: "unknown album" };
  const blocked = await deps.blocked(resourceRef);
  if (blocked) return done("blocked", blocked, { next_attempt_at: later(now, MUSIC_ROUND_COOLDOWN_MS) });
  const decision = await deps.authorize();
  if (!decision.allowed) return { outcome: "suppressed", reason: decision.reason ?? null };
  const state = await deps.wanted(albumIdentityId);
  if (!state || state.status !== "missing")
    return done("not_wanted", state ? `${state.status}${state.reason ? ` (${state.reason})` : ""}` : "unknown album", {
      round_started_at: null,
      first_grab_at: null,
      soulseek_requested_at: null,
      search_count: 0,
      next_attempt_at: later(now, MUSIC_ROUND_COOLDOWN_MS),
    });

  let round = await deps.db
    .selectFrom("music_album_acquisitions")
    .selectAll()
    .where("album_identity_id", "=", albumIdentityId)
    .executeTakeFirst();
  if (!round?.round_started_at || round.soulseek_requested_at) {
    // a new round: indexers first again
    await saveRound(deps.db, albumIdentityId, now, {
      round_started_at: iso(now),
      first_grab_at: null,
      soulseek_requested_at: null,
      search_count: 0,
    });
    round = await deps.db
      .selectFrom("music_album_acquisitions")
      .selectAll()
      .where("album_identity_id", "=", albumIdentityId)
      .executeTakeFirstOrThrow();
  }
  const liveGrab = await deps.db
    .selectFrom("grabs")
    .select(["id", "status"])
    .where("resource_ref", "=", resourceRef)
    .where("status", "in", [...LIVE_GRAB_STATES])
    .executeTakeFirst();

  const handover = async (why: string) => {
    if (!(await deps.soulseekConfigured())) {
      if (liveGrab)
        return done("downloading", `${why}; Soulseek is not configured, waiting for the indexer download`, {
          next_attempt_at: later(now, MUSIC_RECHECK_MS),
        });
      return done("no_source", `${why}; Soulseek is not configured`, {
        round_started_at: null,
        next_attempt_at: later(now, MUSIC_SEARCH_COOLDOWN_MS),
      });
    }
    const requested = await deps.requestSoulseek(albumIdentityId);
    if (!requested.enqueued)
      return done("soulseek_refused", requested.reason ?? why, { next_attempt_at: later(now, MUSIC_RECHECK_MS) });
    return done("soulseek", why, {
      soulseek_requested_at: iso(now),
      next_attempt_at: later(now, MUSIC_ROUND_COOLDOWN_MS),
    });
  };

  if (round.first_grab_at && now.getTime() - Date.parse(round.first_grab_at) >= MUSIC_SOULSEEK_HANDOVER_MS)
    return handover(
      liveGrab
        ? "the indexer download did not complete within 6 hours"
        : `${state.missingTracks} tracks are still missing 6 hours after the first indexer grab`
    );
  if (liveGrab)
    return done("downloading", `grab ${liveGrab.id} is ${liveGrab.status}`, { next_attempt_at: later(now, MUSIC_RECHECK_MS) });
  if (!(await deps.musicIndexersAvailable())) return handover("no music indexer is enabled");

  const result = await deps.searchIndexers(resourceRef);
  const searched: RoundPatch = { last_searched_at: iso(now), search_count: (round.search_count ?? 0) + 1 };
  // a refused dispatch (mode changed mid-search) is not "no release": nothing falls back
  if (!result.grabbed && (result.refusal === "authorization" || !(await deps.authorize()).allowed))
    return done("suppressed", result.reason ?? "music acquisition is suppressed", {
      ...searched,
      next_attempt_at: later(now, MUSIC_RECHECK_MS),
    });
  if (result.grabbed)
    return done(
      "grabbed",
      result.winnerTitle,
      { ...searched, first_grab_at: round.first_grab_at ?? iso(now), next_attempt_at: later(now, MUSIC_RECHECK_MS) },
      result.grabId
    );
  if (result.pendingUntil || result.deferredBy)
    return done("deferred", result.reason, {
      ...searched,
      next_attempt_at:
        result.pendingUntil && Date.parse(result.pendingUntil) > now.getTime()
          ? result.pendingUntil
          : later(now, MUSIC_RECHECK_MS),
    });
  if (result.searchComplete === false && (searched.search_count ?? 0) < MUSIC_INCOMPLETE_SEARCHES)
    return done("deferred", `indexer search was incomplete: ${result.reason ?? "an indexer failed"}`, {
      ...searched,
      next_attempt_at: later(now, MUSIC_RECHECK_MS),
    });
  await saveRound(deps.db, albumIdentityId, now, searched);
  return handover(`no acceptable indexer release${result.reason ? ` (${result.reason})` : ""}`);
}
