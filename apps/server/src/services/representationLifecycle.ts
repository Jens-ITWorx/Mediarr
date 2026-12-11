import type { Db } from "@mediarr/database";
import {
  DEFAULT_REPRESENTATION_LIFECYCLE,
  RepresentationProfileRepository,
  normalizeRepresentationLifecycle,
  type RepresentationLifecyclePolicy,
  type RepresentationProfileView,
  type RepresentationSlot,
} from "@mediarr/domain";
import { retentionControlState } from "./representationRetentionControl.js";

export interface ResolvedRepresentationLifecycle {
  profileId: string | null;
  slotKey: string | null;
  lifecycle: RepresentationLifecyclePolicy;
}

export interface RepresentationRetentionCandidate {
  fileAssetId: string;
  path: string;
  sizeBytes: number;
  eligibleSince: string;
  /** The item the operator will see in the reviewed-retention surface. */
  itemLabel: string;
  /** Kept for an audit trail and never used by the browser to authorize an action. */
  resourceRef: string;
}

/**
 * The server-only, revalidated form of a forecast candidate. A browser can select an asset from a
 * forecast, but only this shape (rebuilt from live Media Truth) may enter the deletion journal.
 */
export interface ResolvedRepresentationRetentionCandidate extends RepresentationRetentionCandidate {
  profileId: string;
  kind: "movie" | "episode";
  identityId: string;
  representationId: string;
  slotKey: string;
  title: string;
  year: number | null;
}

export interface RepresentationSlotForecast {
  slot: string;
  label: string;
  lifecycle: RepresentationLifecyclePolicy;
  monitoredCount: number;
  presentCount: number;
  missingMonitoredCount: number;
  currentBytes: number;
  sampleAverageBytes: number | null;
  forecastAdditionalBytes: number | null;
  projectedBytes: number | null;
  retentionCandidates: RepresentationRetentionCandidate[];
  potentialRetentionBytes: number;
}

export interface RepresentationProfileForecast {
  profileId: string;
  profileName: string;
  domain: string;
  generatedAt: string;
  slots: RepresentationSlotForecast[];
}

function defaults(): RepresentationLifecyclePolicy {
  return normalizeRepresentationLifecycle(DEFAULT_REPRESENTATION_LIFECYCLE);
}

/** Only registered, present import outputs can produce external publishing effects. */
export async function postImportHandoffPaths(
  db: Db,
  paths: readonly string[]
): Promise<{ tdarr: string[]; mediaServer: string[] }> {
  const result = { tdarr: [] as string[], mediaServer: [] as string[] };
  for (const filePath of new Set(paths)) {
    const files = await db
      .selectFrom("file_assets")
      .select("id")
      .where("path", "=", filePath)
      .where("missing_since", "is", null)
      .execute();
    if (files.length === 0) continue;
    const policies = await Promise.all(
      files.map(async (file) => (await resolveFileRepresentationLifecycle(db, file.id)).lifecycle)
    );
    if (policies.every((policy) => policy.publishToTdarr)) result.tdarr.push(filePath);
    if (policies.every((policy) => policy.publishToMediaServer)) result.mediaServer.push(filePath);
  }
  return result;
}

async function profileAndSlotForResource(
  db: Db,
  resourceRef: string,
  slotIdentity: string
): Promise<{ profile: RepresentationProfileView; slot: RepresentationSlot } | null> {
  const [kind, id] = resourceRef.split(":");
  const profiles = new RepresentationProfileRepository(db);
  let profile: RepresentationProfileView | null = null;
  if (kind === "movie" && id) {
    const row = await db
      .selectFrom("movies")
      .select("representation_profile_id")
      .where("identity_id", "=", id)
      .executeTakeFirst();
    profile = await profiles.resolveForItem("movie", row?.representation_profile_id ?? null);
  } else if (kind === "episode" && id) {
    const episode = await db
      .selectFrom("episodes")
      .select("series_identity_id")
      .where("identity_id", "=", id)
      .executeTakeFirst();
    if (episode) {
      const series = await db
        .selectFrom("series")
        .select("representation_profile_id")
        .where("identity_id", "=", episode.series_identity_id)
        .executeTakeFirst();
      profile = await profiles.resolveForItem("series", series?.representation_profile_id ?? null);
    }
  }
  if (!profile) return null;
  const slot = profile.slots.find(
    (candidate) =>
      candidate.key === slotIdentity || (candidate.clientTag ?? candidate.key) === slotIdentity
  );
  return slot ? { profile, slot } : null;
}

export async function resolveResourceRepresentationLifecycle(
  db: Db,
  resourceRef: string,
  slotIdentity: string | null | undefined
): Promise<ResolvedRepresentationLifecycle> {
  if (!slotIdentity) return { profileId: null, slotKey: null, lifecycle: defaults() };
  const resolved = await profileAndSlotForResource(db, resourceRef, slotIdentity);
  if (!resolved) return { profileId: null, slotKey: null, lifecycle: defaults() };
  return {
    profileId: resolved.profile.id,
    slotKey: resolved.slot.key,
    lifecycle: normalizeRepresentationLifecycle(resolved.slot.lifecycle),
  };
}

export async function resolveGrabRepresentationLifecycle(
  db: Db,
  grabId: string
): Promise<ResolvedRepresentationLifecycle> {
  const grab = await db
    .selectFrom("grabs")
    .select(["resource_ref", "representation_slot_key", "representation_slot"])
    .where("id", "=", grabId)
    .executeTakeFirst();
  if (!grab?.resource_ref) return { profileId: null, slotKey: null, lifecycle: defaults() };
  return resolveResourceRepresentationLifecycle(
    db,
    grab.resource_ref,
    grab.representation_slot_key ?? grab.representation_slot
  );
}

export async function resolveFileRepresentationLifecycle(
  db: Db,
  fileAssetId: string
): Promise<ResolvedRepresentationLifecycle> {
  const movieRows = await db
    .selectFrom("movie_representation_files")
    .innerJoin(
      "movie_representations",
      "movie_representations.id",
      "movie_representation_files.representation_id"
    )
    .innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id")
    .innerJoin("movies", "movies.identity_id", "movie_editions.movie_identity_id")
    .select(["movies.identity_id as identity_id", "movie_representations.slot_key as slot_key"])
    .where("movie_representation_files.file_asset_id", "=", fileAssetId)
    .execute();
  const episodeRows = await db
    .selectFrom("episode_representation_files")
    .innerJoin(
      "episode_representations",
      "episode_representations.id",
      "episode_representation_files.representation_id"
    )
    .select([
      "episode_representations.episode_identity_id as identity_id",
      "episode_representations.slot_key as slot_key",
    ])
    .where("episode_representation_files.file_asset_id", "=", fileAssetId)
    .execute();

  const refs = [
    ...movieRows.map((row) => ({ resourceRef: `movie:${row.identity_id}`, slotKey: row.slot_key })),
    ...episodeRows.map((row) => ({
      resourceRef: `episode:${row.identity_id}`,
      slotKey: row.slot_key,
    })),
  ];
  if (refs.length === 0) return { profileId: null, slotKey: null, lifecycle: defaults() };

  const ambiguous = (): ResolvedRepresentationLifecycle => ({
    profileId: null,
    slotKey: null,
    lifecycle: { ...defaults(), publishToTdarr: false, publishToMediaServer: false },
  });
  const slotKeys = new Set(refs.map((ref) => ref.slotKey));
  if (slotKeys.size !== 1) return ambiguous();
  const first = refs[0]!;
  const resolved = await resolveResourceRepresentationLifecycle(
    db,
    first.resourceRef,
    first.slotKey
  );
  if (!resolved.slotKey) return ambiguous();
  for (const ref of refs.slice(1)) {
    const other = await resolveResourceRepresentationLifecycle(db, ref.resourceRef, ref.slotKey);
    if (other.slotKey !== resolved.slotKey || other.profileId !== resolved.profileId)
      return ambiguous();
  }
  return resolved;
}

function isProfileMember(
  assignedProfileId: string | null,
  profile: RepresentationProfileView
): boolean {
  return assignedProfileId === profile.id || (assignedProfileId === null && profile.isDefault);
}

function retentionCandidate(
  lifecycle: RepresentationLifecyclePolicy,
  file: {
    id: string;
    path: string;
    size_bytes: number | string | bigint;
    created_at: string;
    post_processing_until: string | null;
  },
  nowMs: number,
  context: { itemLabel: string; resourceRef: string }
): RepresentationRetentionCandidate | null {
  if (lifecycle.retention.mode !== "managed") return null;
  if (
    file.post_processing_until &&
    (!Number.isFinite(Date.parse(file.post_processing_until)) ||
      Date.parse(file.post_processing_until) > nowMs)
  )
    return null;
  const createdMs = Date.parse(file.created_at);
  if (!Number.isFinite(createdMs)) return null;
  const eligibleMs = createdMs + lifecycle.retention.minimumAgeDays * 86_400_000;
  if (eligibleMs > nowMs) return null;
  return {
    fileAssetId: file.id,
    path: file.path,
    sizeBytes: Number(file.size_bytes ?? 0),
    eligibleSince: new Date(eligibleMs).toISOString(),
    itemLabel: context.itemLabel,
    resourceRef: context.resourceRef,
  };
}

function episodeLabel(
  seriesTitle: string,
  season: number,
  episode: number,
  title: string | null
): string {
  const code = `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;
  return title ? `${seriesTitle} · ${code} · ${title}` : `${seriesTitle} · ${code}`;
}

async function actionableRetentionCandidate(
  db: Db,
  candidate: ResolvedRepresentationRetentionCandidate,
  now: Date
): Promise<ResolvedRepresentationRetentionCandidate | null> {
  const control = await retentionControlState(
    db,
    {
      profileId: candidate.profileId,
      slotKey: candidate.slotKey,
      fileAssetId: candidate.fileAssetId,
      eligibleSince: candidate.eligibleSince,
    },
    now
  );
  return control.actionable ? candidate : null;
}

/**
 * Rebuild one reviewed retention target from current Media Truth. This intentionally accepts only
 * a single live regular representation mapping: retiring one file must never silently retire a
 * multi-file slot or a byte shared between two representation rows. Grace/protect/postpone are
 * checked here as part of the live resolver so both request-time and execution-time revalidation
 * fail closed when operator intent changes after a job was queued.
 */
export async function resolveRepresentationRetentionCandidate(
  db: Db,
  profileId: string,
  fileAssetId: string,
  now = new Date()
): Promise<ResolvedRepresentationRetentionCandidate | null> {
  const profiles = new RepresentationProfileRepository(db);
  const profile = await profiles.get(profileId);
  if (!profile || (profile.domain !== "movie" && profile.domain !== "series")) return null;

  const file = await db
    .selectFrom("file_assets")
    .select(["id", "path", "size_bytes", "created_at", "missing_since", "post_processing_until"])
    .where("id", "=", fileAssetId)
    .executeTakeFirst();
  if (!file || file.missing_since !== null) return null;

  const movieRows = await db
    .selectFrom("movie_representation_files")
    .innerJoin(
      "movie_representations",
      "movie_representations.id",
      "movie_representation_files.representation_id"
    )
    .innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id")
    .innerJoin("movies", "movies.identity_id", "movie_editions.movie_identity_id")
    .select([
      "movie_representations.id as representation_id",
      "movie_representations.slot_key as slot_key",
      "movie_representations.monitored as representation_monitored",
      "movie_editions.is_default as is_default",
      "movies.identity_id as identity_id",
      "movies.monitored as parent_monitored",
      "movies.title as title",
      "movies.year as year",
    ])
    .where("movie_representation_files.file_asset_id", "=", fileAssetId)
    .execute();
  const episodeRows = await db
    .selectFrom("episode_representation_files")
    .innerJoin(
      "episode_representations",
      "episode_representations.id",
      "episode_representation_files.representation_id"
    )
    .innerJoin("episodes", "episodes.identity_id", "episode_representations.episode_identity_id")
    .innerJoin("series", "series.identity_id", "episodes.series_identity_id")
    .select([
      "episode_representations.id as representation_id",
      "episode_representations.slot_key as slot_key",
      "episode_representations.monitored as representation_monitored",
      "episodes.identity_id as identity_id",
      "episodes.monitored as episode_monitored",
      "episodes.season_number as season_number",
      "episodes.episode_number as episode_number",
      "episodes.title as episode_title",
      "series.monitored as parent_monitored",
      "series.title as title",
      "series.year as year",
    ])
    .where("episode_representation_files.file_asset_id", "=", fileAssetId)
    .execute();

  if (movieRows.length + episodeRows.length !== 1) return null;
  const nowMs = now.getTime();

  if (movieRows.length === 1) {
    const row = movieRows[0]!;
    if (
      profile.domain !== "movie" ||
      row.is_default !== 1 ||
      row.parent_monitored !== 1 ||
      row.representation_monitored !== 1
    )
      return null;
    const resolved = await resolveResourceRepresentationLifecycle(
      db,
      `movie:${row.identity_id}`,
      row.slot_key
    );
    if (resolved.profileId !== profileId || resolved.slotKey !== row.slot_key) return null;
    const liveFiles = await db
      .selectFrom("movie_representation_files")
      .innerJoin("file_assets", "file_assets.id", "movie_representation_files.file_asset_id")
      .select("file_assets.id")
      .where("movie_representation_files.representation_id", "=", row.representation_id)
      .where("file_assets.missing_since", "is", null)
      .execute();
    if (liveFiles.length !== 1 || liveFiles[0]!.id !== fileAssetId) return null;
    const candidate = retentionCandidate(resolved.lifecycle, file, nowMs, {
      itemLabel: row.year === null ? row.title : `${row.title} (${row.year})`,
      resourceRef: `movie:${row.identity_id}`,
    });
    if (!candidate) return null;
    return actionableRetentionCandidate(
      db,
      {
        ...candidate,
        profileId,
        kind: "movie",
        identityId: row.identity_id,
        representationId: row.representation_id,
        slotKey: row.slot_key,
        title: row.title,
        year: row.year,
      },
      now
    );
  }

  const row = episodeRows[0]!;
  if (
    profile.domain !== "series" ||
    row.parent_monitored !== 1 ||
    row.episode_monitored !== 1 ||
    row.representation_monitored !== 1
  )
    return null;
  const resolved = await resolveResourceRepresentationLifecycle(
    db,
    `episode:${row.identity_id}`,
    row.slot_key
  );
  if (resolved.profileId !== profileId || resolved.slotKey !== row.slot_key) return null;
  const liveFiles = await db
    .selectFrom("episode_representation_files")
    .innerJoin("file_assets", "file_assets.id", "episode_representation_files.file_asset_id")
    .select("file_assets.id")
    .where("episode_representation_files.representation_id", "=", row.representation_id)
    .where("file_assets.missing_since", "is", null)
    .execute();
  if (liveFiles.length !== 1 || liveFiles[0]!.id !== fileAssetId) return null;
  const candidate = retentionCandidate(resolved.lifecycle, file, nowMs, {
    itemLabel: episodeLabel(row.title, row.season_number, row.episode_number, row.episode_title),
    resourceRef: `episode:${row.identity_id}`,
  });
  if (!candidate) return null;
  return actionableRetentionCandidate(
    db,
    {
      ...candidate,
      profileId,
      kind: "episode",
      identityId: row.identity_id,
      representationId: row.representation_id,
      slotKey: row.slot_key,
      title: row.title,
      year: row.year,
    },
    now
  );
}

export async function representationProfileForecast(
  db: Db,
  profileId: string,
  now = new Date()
): Promise<RepresentationProfileForecast | null> {
  const profiles = new RepresentationProfileRepository(db);
  const profile = await profiles.get(profileId);
  if (!profile || (profile.domain !== "movie" && profile.domain !== "series")) return null;

  const slots = profile.slots.map((slot) => ({
    slot,
    lifecycle: normalizeRepresentationLifecycle(slot.lifecycle),
    monitoredCount: 0,
    presentCount: 0,
    missingMonitoredCount: 0,
    assetSizes: new Map<string, number>(),
    retention: new Map<string, RepresentationRetentionCandidate>(),
  }));
  const nowMs = now.getTime();

  if (profile.domain === "movie") {
    const movies = await db
      .selectFrom("movies")
      .select(["identity_id", "representation_profile_id", "monitored", "title", "year"])
      .execute();
    for (const movie of movies) {
      if (movie.monitored !== 1 || !isProfileMember(movie.representation_profile_id, profile))
        continue;
      const edition = await db
        .selectFrom("movie_editions")
        .select("id")
        .where("movie_identity_id", "=", movie.identity_id)
        .orderBy("is_default", "desc")
        .executeTakeFirst();
      if (!edition) continue;
      for (const state of slots) {
        const rep = await db
          .selectFrom("movie_representations")
          .select(["id", "monitored"])
          .where("edition_id", "=", edition.id)
          .where("slot_key", "=", state.slot.key)
          .executeTakeFirst();
        const monitored = rep ? rep.monitored === 1 : state.slot.required;
        if (!monitored) continue;
        state.monitoredCount++;
        const files = rep
          ? await db
              .selectFrom("movie_representation_files")
              .innerJoin(
                "file_assets",
                "file_assets.id",
                "movie_representation_files.file_asset_id"
              )
              .select([
                "file_assets.id",
                "file_assets.path",
                "file_assets.size_bytes",
                "file_assets.created_at",
                "file_assets.post_processing_until",
              ])
              .where("movie_representation_files.representation_id", "=", rep.id)
              .where("file_assets.missing_since", "is", null)
              .execute()
          : [];
        if (files.length === 0) state.missingMonitoredCount++;
        else state.presentCount++;
        for (const file of files) {
          state.assetSizes.set(file.id, Number(file.size_bytes ?? 0));
          if (files.length === 1) {
            const candidate = retentionCandidate(state.lifecycle, file, nowMs, {
              itemLabel: movie.year === null ? movie.title : `${movie.title} (${movie.year})`,
              resourceRef: `movie:${movie.identity_id}`,
            });
            if (candidate) state.retention.set(file.id, candidate);
          }
        }
      }
    }
  } else {
    const seriesRows = await db
      .selectFrom("series")
      .select(["identity_id", "representation_profile_id", "monitored", "title", "year"])
      .execute();
    for (const series of seriesRows) {
      if (series.monitored !== 1 || !isProfileMember(series.representation_profile_id, profile))
        continue;
      const episodes = await db
        .selectFrom("episodes")
        .select(["identity_id", "monitored", "season_number", "episode_number", "title"])
        .where("series_identity_id", "=", series.identity_id)
        .execute();
      for (const episode of episodes) {
        if (episode.monitored !== 1) continue;
        for (const state of slots) {
          const rep = await db
            .selectFrom("episode_representations")
            .select(["id", "monitored"])
            .where("episode_identity_id", "=", episode.identity_id)
            .where("slot_key", "=", state.slot.key)
            .executeTakeFirst();
          const monitored = rep ? rep.monitored === 1 : state.slot.required;
          if (!monitored) continue;
          state.monitoredCount++;
          const files = rep
            ? await db
                .selectFrom("episode_representation_files")
                .innerJoin(
                  "file_assets",
                  "file_assets.id",
                  "episode_representation_files.file_asset_id"
                )
                .select([
                  "file_assets.id",
                  "file_assets.path",
                  "file_assets.size_bytes",
                  "file_assets.created_at",
                  "file_assets.post_processing_until",
                ])
                .where("episode_representation_files.representation_id", "=", rep.id)
                .where("file_assets.missing_since", "is", null)
                .execute()
            : [];
          if (files.length === 0) state.missingMonitoredCount++;
          else state.presentCount++;
          for (const file of files) {
            state.assetSizes.set(file.id, Number(file.size_bytes ?? 0));
            if (files.length === 1) {
              const candidate = retentionCandidate(state.lifecycle, file, nowMs, {
                itemLabel: episodeLabel(
                  series.title,
                  episode.season_number,
                  episode.episode_number,
                  episode.title
                ),
                resourceRef: `episode:${episode.identity_id}`,
              });
              if (candidate) state.retention.set(file.id, candidate);
            }
          }
        }
      }
    }
  }

  return {
    profileId: profile.id,
    profileName: profile.name,
    domain: profile.domain,
    generatedAt: now.toISOString(),
    slots: slots.map((state): RepresentationSlotForecast => {
      const sizes = [...state.assetSizes.values()];
      const currentBytes = sizes.reduce((sum, size) => sum + size, 0);
      const sampleAverageBytes = sizes.length > 0 ? Math.round(currentBytes / sizes.length) : null;
      const forecastAdditionalBytes =
        state.missingMonitoredCount === 0
          ? 0
          : sampleAverageBytes === null
            ? null
            : sampleAverageBytes * state.missingMonitoredCount;
      const projectedBytes =
        forecastAdditionalBytes === null ? null : currentBytes + forecastAdditionalBytes;
      const retentionCandidates = [...state.retention.values()];
      return {
        slot: state.slot.key,
        label: state.slot.label,
        lifecycle: state.lifecycle,
        monitoredCount: state.monitoredCount,
        presentCount: state.presentCount,
        missingMonitoredCount: state.missingMonitoredCount,
        currentBytes,
        sampleAverageBytes,
        forecastAdditionalBytes,
        projectedBytes,
        retentionCandidates,
        potentialRetentionBytes: retentionCandidates.reduce(
          (sum, candidate) => sum + candidate.sizeBytes,
          0
        ),
      };
    }),
  };
}
