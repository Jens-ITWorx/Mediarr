import { createHash } from "node:crypto";
import type { Db } from "@mediarr/database";

export type RepresentationGapDomain =
  "movie" | "series" | "music" | "book" | "audiobook" | "comic" | "podcast" | "creator" | "rom";

export type RepresentationGapKind = "missing_mapping" | "missing_asset" | "stale_asset";

export interface RepresentationGap {
  id: string;
  domain: RepresentationGapDomain;
  kind: RepresentationGapKind;
  resourceRef: string;
  targetRef: string;
  label: string;
  detail: string;
  fileAssetId: string | null;
  handoff: {
    href: string;
    label: string;
  };
}

export interface RepresentationGapReport {
  generatedAt: string;
  total: number;
  truncated: boolean;
  byDomain: Partial<Record<RepresentationGapDomain, number>>;
  byKind: Partial<Record<RepresentationGapKind, number>>;
  gaps: RepresentationGap[];
}

export type RepresentationGapRepairKind =
  "restore_presence" | "rebuild_ownership" | "restore_and_rebuild";

export interface RepresentationGapRepairCandidate {
  id: string;
  fileAssetId: string;
  kind: RepresentationGapRepairKind;
  actionable: boolean;
  reviewReason: string | null;
}

export interface RepresentationGapRepairEvidence {
  candidateId: string;
  kind: RepresentationGapRepairKind;
  actionable: boolean;
  reviewReason: string | null;
}

export interface RepresentationGapRepairReport extends Omit<RepresentationGapReport, "gaps"> {
  repairSummary: {
    actionable: number;
    reviewRequired: number;
  };
  gaps: Array<RepresentationGap & { repair: RepresentationGapRepairEvidence | null }>;
}

/**
 * Join bounded, live Workbench repair evidence to the read-only contradiction report without
 * exposing paths or weakening the repair engine. Candidate ids are opaque hashes over current
 * evidence; preview/apply still re-prove the underlying file, binding and ownership state.
 */
export function attachRepresentationGapRepairs(
  report: RepresentationGapReport,
  candidates: RepresentationGapRepairCandidate[]
): RepresentationGapRepairReport {
  const byAsset = new Map(candidates.map((candidate) => [candidate.fileAssetId, candidate]));
  let actionable = 0;
  let reviewRequired = 0;
  const gaps = report.gaps.map((item) => {
    const candidate = item.fileAssetId ? (byAsset.get(item.fileAssetId) ?? null) : null;
    if (candidate?.actionable) actionable += 1;
    else if (candidate) reviewRequired += 1;
    return {
      ...item,
      repair: candidate
        ? {
            candidateId: candidate.id,
            kind: candidate.kind,
            actionable: candidate.actionable,
            reviewReason: candidate.reviewReason,
          }
        : null,
    };
  });
  return {
    ...report,
    repairSummary: { actionable, reviewRequired },
    gaps,
  };
}

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;
// Each source query filters contradictions in SQL before this cap; healthy inventory cannot
// consume the bounded review window and hide a later gap.
const QUERY_LIMIT = 1_500;
const MAPPING_QUERY_CHUNK_SIZE = 400;

function boundedRows<T>(rows: T[]): { rows: T[]; truncated: boolean } {
  return {
    rows: rows.slice(0, QUERY_LIMIT),
    truncated: rows.length > QUERY_LIMIT,
  };
}

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let offset = 0; offset < items.length; offset += size) {
    result.push(items.slice(offset, offset + size));
  }
  return result;
}

function stableId(
  domain: RepresentationGapDomain,
  kind: RepresentationGapKind,
  targetRef: string,
  fileAssetId: string | null
): string {
  return createHash("sha256")
    .update([domain, kind, targetRef, fileAssetId ?? ""].join("\u0000"))
    .digest("base64url");
}

function gap(
  domain: RepresentationGapDomain,
  kind: RepresentationGapKind,
  input: Omit<RepresentationGap, "id" | "domain" | "kind" | "handoff">
): RepresentationGap {
  return {
    id: stableId(domain, kind, input.targetRef, input.fileAssetId),
    domain,
    kind,
    ...input,
    handoff: {
      href: "/workbench#workbench-repairs",
      label: "Open Restore / rebuild",
    },
  };
}

function missingKind(
  fileAssetId: string | null,
  missingSince: string | null
): RepresentationGapKind {
  if (fileAssetId === null) return "missing_mapping";
  return missingSince === null ? "missing_asset" : "stale_asset";
}

function humanYear(title: string, year: number | null): string {
  return year === null ? title : `${title} (${year})`;
}

/**
 * Read-only integrity projection for canonical state that claims a representation/target is fulfilled
 * while no current live file backs that claim. This deliberately does NOT turn ordinary Wanted state
 * into an integrity incident: expected missing media belongs in Wanted, while this surface is for
 * contradictions between canonical state and Media Truth.
 *
 * No path leaves this boundary. Every row contains only canonical opaque ids and human-facing labels.
 */
export async function representationGapReport(
  db: Db,
  requestedLimit = DEFAULT_LIMIT
): Promise<RepresentationGapReport> {
  const limit = Math.min(Math.max(Math.trunc(requestedLimit) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  const gaps: RepresentationGap[] = [];
  let total = 0;
  let sourceTruncated = false;
  const byDomain: RepresentationGapReport["byDomain"] = {};
  const byKind: RepresentationGapReport["byKind"] = {};

  const push = (candidate: RepresentationGap): void => {
    total += 1;
    byDomain[candidate.domain] = (byDomain[candidate.domain] ?? 0) + 1;
    byKind[candidate.kind] = (byKind[candidate.kind] ?? 0) + 1;
    if (gaps.length < limit) gaps.push(candidate);
  };

  const movieCandidates = await db
    .selectFrom("movie_representations as rep")
    .innerJoin("movie_editions as edition", "edition.id", "rep.edition_id")
    .innerJoin("movies as movie", "movie.identity_id", "edition.movie_identity_id")
    .select([
      "rep.id as representationId",
      "rep.slot_key as slotKey",
      "rep.status as representationStatus",
      "movie.identity_id as identityId",
      "movie.title as title",
      "movie.year as year",
    ])
    .where("rep.monitored", "=", 1)
    .where("rep.status", "in", ["filled", "upgradable"])
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("movie_representation_files as mapping")
            .innerJoin("file_assets as liveAsset", "liveAsset.id", "mapping.file_asset_id")
            .select("mapping.representation_id")
            .whereRef("mapping.representation_id", "=", "rep.id")
            .where("liveAsset.missing_since", "is", null)
        )
      )
    )
    .orderBy("rep.id")
    .limit(QUERY_LIMIT + 1)
    .execute();
  const boundedMovies = boundedRows(movieCandidates);
  if (boundedMovies.truncated) sourceTruncated = true;

  const movieMappings = new Map<
    string,
    Array<{ fileAssetId: string; resolvedAssetId: string | null; missingSince: string | null }>
  >();
  for (const representationIds of chunks(
    boundedMovies.rows.map((row) => row.representationId),
    MAPPING_QUERY_CHUNK_SIZE
  )) {
    const mappings = await db
      .selectFrom("movie_representation_files as mapping")
      .leftJoin("file_assets as asset", "asset.id", "mapping.file_asset_id")
      .select([
        "mapping.representation_id as representationId",
        "mapping.file_asset_id as fileAssetId",
        "asset.id as resolvedAssetId",
        "asset.missing_since as missingSince",
      ])
      .where("mapping.representation_id", "in", representationIds)
      .orderBy("mapping.representation_id")
      .orderBy("mapping.file_asset_id")
      .execute();
    for (const mapping of mappings) {
      const group = movieMappings.get(mapping.representationId) ?? [];
      group.push(mapping);
      movieMappings.set(mapping.representationId, group);
    }
  }
  for (const row of boundedMovies.rows) {
    const mappings = movieMappings.get(row.representationId) ?? [];
    const live = mappings.some(
      (item) => item.resolvedAssetId !== null && item.missingSince === null
    );
    if (live) continue;
    const fileAssetId = mappings[0]?.fileAssetId ?? null;
    const missingSince = mappings[0]?.missingSince ?? null;
    push(
      gap("movie", missingKind(fileAssetId, missingSince), {
        resourceRef: `movie:${row.identityId}`,
        targetRef: `movie-representation:${row.representationId}`,
        label: humanYear(row.title, row.year),
        detail: `Representation slot ${row.slotKey} is marked ${row.representationStatus} without a current live file.`,
        fileAssetId,
      })
    );
  }

  const episodeCandidates = await db
    .selectFrom("episode_representations as rep")
    .innerJoin("episodes as episode", "episode.identity_id", "rep.episode_identity_id")
    .innerJoin("series as series", "series.identity_id", "episode.series_identity_id")
    .select([
      "rep.id as representationId",
      "rep.slot_key as slotKey",
      "rep.status as representationStatus",
      "episode.identity_id as episodeId",
      "episode.season_number as seasonNumber",
      "episode.episode_number as episodeNumber",
      "episode.title as episodeTitle",
      "series.title as seriesTitle",
    ])
    .where("rep.monitored", "=", 1)
    .where("rep.status", "in", ["filled", "upgradable"])
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("episode_representation_files as mapping")
            .innerJoin("file_assets as liveAsset", "liveAsset.id", "mapping.file_asset_id")
            .select("mapping.representation_id")
            .whereRef("mapping.representation_id", "=", "rep.id")
            .where("liveAsset.missing_since", "is", null)
        )
      )
    )
    .orderBy("rep.id")
    .limit(QUERY_LIMIT + 1)
    .execute();
  const boundedEpisodes = boundedRows(episodeCandidates);
  if (boundedEpisodes.truncated) sourceTruncated = true;

  const episodeMappings = new Map<
    string,
    Array<{ fileAssetId: string; resolvedAssetId: string | null; missingSince: string | null }>
  >();
  for (const representationIds of chunks(
    boundedEpisodes.rows.map((row) => row.representationId),
    MAPPING_QUERY_CHUNK_SIZE
  )) {
    const mappings = await db
      .selectFrom("episode_representation_files as mapping")
      .leftJoin("file_assets as asset", "asset.id", "mapping.file_asset_id")
      .select([
        "mapping.representation_id as representationId",
        "mapping.file_asset_id as fileAssetId",
        "asset.id as resolvedAssetId",
        "asset.missing_since as missingSince",
      ])
      .where("mapping.representation_id", "in", representationIds)
      .orderBy("mapping.representation_id")
      .orderBy("mapping.file_asset_id")
      .execute();
    for (const mapping of mappings) {
      const group = episodeMappings.get(mapping.representationId) ?? [];
      group.push(mapping);
      episodeMappings.set(mapping.representationId, group);
    }
  }
  for (const row of boundedEpisodes.rows) {
    const mappings = episodeMappings.get(row.representationId) ?? [];
    const live = mappings.some(
      (item) => item.resolvedAssetId !== null && item.missingSince === null
    );
    if (live) continue;
    const fileAssetId = mappings[0]?.fileAssetId ?? null;
    const missingSince = mappings[0]?.missingSince ?? null;
    const episodeCode = `S${String(row.seasonNumber).padStart(2, "0")}E${String(row.episodeNumber).padStart(2, "0")}`;
    push(
      gap("series", missingKind(fileAssetId, missingSince), {
        resourceRef: `episode:${row.episodeId}`,
        targetRef: `episode-representation:${row.representationId}`,
        label: `${row.seriesTitle} · ${episodeCode}${row.episodeTitle ? ` · ${row.episodeTitle}` : ""}`,
        detail: `Representation slot ${row.slotKey} is marked ${row.representationStatus} without a current live file.`,
        fileAssetId,
      })
    );
  }

  const podcastCandidates = await db
    .selectFrom("podcast_episodes as item")
    .leftJoin("file_assets as asset", "asset.id", "item.file_asset_id")
    .select([
      "item.identity_id as identityId",
      "item.title as title",
      "item.file_asset_id as fileAssetId",
      "asset.id as resolvedAssetId",
      "asset.missing_since as missingSince",
    ])
    .where("item.monitored", "=", 1)
    .where("item.wanted", "=", 0)
    .where("item.file_asset_id", "is not", null)
    .where((eb) => eb.or([eb("asset.id", "is", null), eb("asset.missing_since", "is not", null)]))
    .orderBy("item.identity_id")
    .limit(QUERY_LIMIT + 1)
    .execute();
  const boundedPodcasts = boundedRows(podcastCandidates);
  if (boundedPodcasts.truncated) sourceTruncated = true;
  for (const row of boundedPodcasts.rows) {
    if (row.resolvedAssetId !== null && row.missingSince === null) continue;
    push(
      gap("podcast", missingKind(row.fileAssetId, row.missingSince), {
        resourceRef: `podcast-episode:${row.identityId}`,
        targetRef: `podcast-episode:${row.identityId}`,
        label: row.title.trim() || "Podcast episode",
        detail:
          "This monitored podcast episode still references an attachment that is no longer live.",
        fileAssetId: row.fileAssetId,
      })
    );
  }

  const creatorCandidates = await db
    .selectFrom("creator_media as item")
    .leftJoin("file_assets as asset", "asset.id", "item.file_asset_id")
    .select([
      "item.identity_id as identityId",
      "item.title as title",
      "item.file_asset_id as fileAssetId",
      "asset.id as resolvedAssetId",
      "asset.missing_since as missingSince",
    ])
    .where("item.monitored", "=", 1)
    .where("item.wanted", "=", 0)
    .where("item.file_asset_id", "is not", null)
    .where((eb) => eb.or([eb("asset.id", "is", null), eb("asset.missing_since", "is not", null)]))
    .orderBy("item.identity_id")
    .limit(QUERY_LIMIT + 1)
    .execute();
  const boundedCreators = boundedRows(creatorCandidates);
  if (boundedCreators.truncated) sourceTruncated = true;
  for (const row of boundedCreators.rows) {
    if (row.resolvedAssetId !== null && row.missingSince === null) continue;
    push(
      gap("creator", missingKind(row.fileAssetId, row.missingSince), {
        resourceRef: `creator-item:${row.identityId}`,
        targetRef: `creator-item:${row.identityId}`,
        label: row.title.trim() || "Creator item",
        detail:
          "This monitored creator item still references an attachment that is no longer live.",
        fileAssetId: row.fileAssetId,
      })
    );
  }

  const comicCandidates = await db
    .selectFrom("comic_issues as item")
    .innerJoin("comic_series as series", "series.identity_id", "item.series_identity_id")
    .leftJoin("file_assets as asset", "asset.id", "item.file_asset_id")
    .select([
      "item.identity_id as identityId",
      "item.issue_identifier as issueIdentifier",
      "item.title as title",
      "item.file_asset_id as fileAssetId",
      "series.title as seriesTitle",
      "asset.id as resolvedAssetId",
      "asset.missing_since as missingSince",
    ])
    .where("item.monitored", "=", 1)
    .where("item.wanted", "=", 0)
    .where("item.file_asset_id", "is not", null)
    .where((eb) => eb.or([eb("asset.id", "is", null), eb("asset.missing_since", "is not", null)]))
    .orderBy("item.identity_id")
    .limit(QUERY_LIMIT + 1)
    .execute();
  const boundedComics = boundedRows(comicCandidates);
  if (boundedComics.truncated) sourceTruncated = true;
  for (const row of boundedComics.rows) {
    if (row.resolvedAssetId !== null && row.missingSince === null) continue;
    push(
      gap("comic", missingKind(row.fileAssetId, row.missingSince), {
        resourceRef: `comic-issue:${row.identityId}`,
        targetRef: `comic-issue:${row.identityId}`,
        label: `${row.seriesTitle} #${row.issueIdentifier}${row.title ? ` · ${row.title}` : ""}`,
        detail: "This monitored comic issue still references an attachment that is no longer live.",
        fileAssetId: row.fileAssetId,
      })
    );
  }

  const bookCandidates = await db
    .selectFrom("book_format_targets as target")
    .innerJoin("works as work", "work.identity_id", "target.work_identity_id")
    .leftJoin("file_assets as asset", "asset.id", "target.fulfilled_asset_id")
    .select([
      "target.id as targetId",
      "target.work_identity_id as workId",
      "target.format as format",
      "target.fulfilled_asset_id as fileAssetId",
      "work.title as title",
      "asset.id as resolvedAssetId",
      "asset.missing_since as missingSince",
    ])
    .where("target.monitored", "=", 1)
    .where("target.state", "=", "fulfilled")
    .where((eb) => eb.or([eb("asset.id", "is", null), eb("asset.missing_since", "is not", null)]))
    .orderBy("target.id")
    .limit(QUERY_LIMIT + 1)
    .execute();
  const boundedBooks = boundedRows(bookCandidates);
  if (boundedBooks.truncated) sourceTruncated = true;
  for (const row of boundedBooks.rows) {
    if (row.resolvedAssetId !== null && row.missingSince === null) continue;
    push(
      gap("book", missingKind(row.fileAssetId, row.missingSince), {
        resourceRef: `book:${row.workId}`,
        targetRef: `book-format-target:${row.targetId}`,
        label: `${row.title} · ${row.format.toUpperCase()}`,
        detail: "This monitored format target is marked fulfilled without a current live asset.",
        fileAssetId: row.fileAssetId,
      })
    );
  }

  const audiobookCandidates = await db
    .selectFrom("audiobook_parts as part")
    .innerJoin(
      "audiobook_representations as representation",
      "representation.id",
      "part.representation_id"
    )
    .innerJoin(
      "audiobook_editions as edition",
      "edition.identity_id",
      "representation.edition_identity_id"
    )
    .innerJoin("works as work", "work.identity_id", "edition.work_identity_id")
    .leftJoin("file_assets as asset", "asset.id", "part.file_asset_id")
    .select([
      "part.id as partId",
      "part.part_number as partNumber",
      "part.file_asset_id as fileAssetId",
      "representation.id as representationId",
      "edition.identity_id as editionId",
      "work.title as title",
      "asset.id as resolvedAssetId",
      "asset.missing_since as missingSince",
    ])
    .where("edition.monitored", "=", 1)
    .where("part.status", "=", "present")
    .where((eb) => eb.or([eb("asset.id", "is", null), eb("asset.missing_since", "is not", null)]))
    .orderBy("part.id")
    .limit(QUERY_LIMIT + 1)
    .execute();
  const boundedAudiobooks = boundedRows(audiobookCandidates);
  if (boundedAudiobooks.truncated) sourceTruncated = true;
  for (const row of boundedAudiobooks.rows) {
    if (row.resolvedAssetId !== null && row.missingSince === null) continue;
    push(
      gap("audiobook", missingKind(row.fileAssetId, row.missingSince), {
        resourceRef: `audiobook-edition:${row.editionId}`,
        targetRef: `audiobook-part:${row.partId}`,
        label: `${row.title} · part ${row.partNumber}`,
        detail: "This audiobook part is marked present without a current live asset.",
        fileAssetId: row.fileAssetId,
      })
    );
  }

  const musicCandidates = await db
    .selectFrom("track_file_mappings as mapping")
    .innerJoin("tracks as track", "track.id", "mapping.track_id")
    .leftJoin("file_assets as asset", "asset.id", "mapping.file_asset_id")
    .select([
      "track.id as trackId",
      "track.title as title",
      "track.disc_number as discNumber",
      "track.track_number as trackNumber",
      "mapping.file_asset_id as fileAssetId",
      "asset.id as resolvedAssetId",
      "asset.missing_since as missingSince",
    ])
    .where("track.monitored", "=", 1)
    .where((eb) => eb.or([eb("asset.id", "is", null), eb("asset.missing_since", "is not", null)]))
    .orderBy("track.id")
    .orderBy("mapping.file_asset_id")
    .limit(QUERY_LIMIT + 1)
    .execute();
  const boundedMusic = boundedRows(musicCandidates);
  if (boundedMusic.truncated) sourceTruncated = true;
  for (const row of boundedMusic.rows) {
    if (row.resolvedAssetId !== null && row.missingSince === null) continue;
    push(
      gap("music", missingKind(row.fileAssetId, row.missingSince), {
        resourceRef: `track:${row.trackId}`,
        targetRef: `track:${row.trackId}`,
        label: `D${row.discNumber}T${row.trackNumber} · ${row.title}`,
        detail: "This monitored track mapping points to an asset that is no longer live.",
        fileAssetId: row.fileAssetId,
      })
    );
  }

  const gameCandidates = await db
    .selectFrom("game_editions as edition")
    .innerJoin("games as game", "game.identity_id", "edition.game_identity_id")
    .leftJoin("file_assets as asset", "asset.id", "edition.file_asset_id")
    .select([
      "edition.id as editionId",
      "edition.file_asset_id as fileAssetId",
      "game.identity_id as gameId",
      "game.title as title",
      "asset.id as resolvedAssetId",
      "asset.missing_since as missingSince",
    ])
    .where("game.monitored", "=", 1)
    .where("edition.file_asset_id", "is not", null)
    .where((eb) => eb.or([eb("asset.id", "is", null), eb("asset.missing_since", "is not", null)]))
    .orderBy("edition.id")
    .limit(QUERY_LIMIT + 1)
    .execute();
  const boundedGames = boundedRows(gameCandidates);
  if (boundedGames.truncated) sourceTruncated = true;
  for (const row of boundedGames.rows) {
    if (row.resolvedAssetId !== null && row.missingSince === null) continue;
    push(
      gap("rom", missingKind(row.fileAssetId, row.missingSince), {
        resourceRef: `game:${row.gameId}`,
        targetRef: `game-edition:${row.editionId}`,
        label: row.title,
        detail: "This monitored game edition points to a file asset that is no longer live.",
        fileAssetId: row.fileAssetId,
      })
    );
  }

  gaps.sort(
    (left, right) =>
      left.domain.localeCompare(right.domain) ||
      left.label.localeCompare(right.label) ||
      left.targetRef.localeCompare(right.targetRef)
  );
  return {
    generatedAt: new Date().toISOString(),
    total,
    truncated: sourceTruncated || total > limit,
    byDomain,
    byKind,
    gaps,
  };
}
