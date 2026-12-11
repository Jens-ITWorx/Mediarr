import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import { sanitizeForEgress } from "@mediarr/networking";
import {
  audiobookAcquisitionAdmissibility,
  audiobookAlternateAdmissibility,
  readOpenAudiobookRepresentationWish,
} from "@mediarr/audiobooks";
import { evaluateEditionCutoff } from "./audiobookRepresentationWishes.js";
import { SUPPORTED_FORMATS } from "@mediarr/books";
import {
  AcquisitionExclusionRepository,
  describeMovieAvailability,
  loadMovieAvailability,
} from "@mediarr/domain";
import { TombstoneService } from "@mediarr/metadata";
import type { Runtime } from "./runtime.js";

type ExplainRuntime = Pick<Runtime, "commands" | "mode">;
export type ExplanationReason = { code: string; text: string };

export interface ResourceExplanation {
  version: 1;
  resourceRef: string;
  title: string;
  monitored: { value: boolean; reason: string };
  /** `expected` is set for track-based items (albums), where completeness is per track. */
  files: { present: number; expected?: number };
  /** Whether automatic search would currently consider this item, and every reason it would not. */
  /** `note`: what the search would look for when that is not obvious (ledger #286 wishes) */
  search: { eligible: boolean; blockers: ExplanationReason[]; note?: string };
  representations: { slot: string; monitored: boolean; status: string; presentFiles: number }[];
  lastDecision: {
    decidedAt: string;
    winnerTitle: string | null;
    candidates: number;
    rejected: number;
    topRejections: { reason: string; count: number }[];
  } | null;
}

/**
 * One read-only "why" answer per library item, assembled from the same evidence the acquisition
 * path uses (exclusions, tombstones, runtime mode, Observe, release status, files, decisions).
 * It never changes state and never exposes paths.
 */
export async function explainResource(
  db: Db,
  runtime: ExplainRuntime,
  resourceRef: string
): Promise<ResourceExplanation> {
  const match =
    /^(movie|series|album|book-work|audiobook-edition|comic-issue|podcast-episode|creator-media|game):([0-9a-f-]{36})$/.exec(
      resourceRef
    );
  if (!match)
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.explanations_support_movie_series_album_9bdc78ceab"),
      400
    );
  if (match[1] === "comic-issue") return explainComicIssue(db, runtime, resourceRef, match[2]!);
  if (match[1] === "game") return explainGame(db, runtime, resourceRef, match[2]!);
  if (match[1] === "creator-media") return explainCreatorMedia(db, runtime, resourceRef, match[2]!);
  if (match[1] === "podcast-episode")
    return explainPodcastEpisode(db, runtime, resourceRef, match[2]!);
  if (match[1] === "audiobook-edition")
    return explainAudiobook(db, runtime, resourceRef, match[2]!);
  if (match[1] === "album") return explainAlbum(db, runtime, resourceRef, match[2]!);
  if (match[1] === "book-work") return explainBook(db, runtime, resourceRef, match[2]!);
  const kind = match[1] as "movie" | "series";
  const identityId = match[2]!;
  const row =
    kind === "movie"
      ? await db
          .selectFrom("movies")
          .select(["title", "monitored", "status", "year"])
          .where("identity_id", "=", identityId)
          .executeTakeFirst()
      : await db
          .selectFrom("series")
          .select(["title", "monitored", "status", "year"])
          .where("identity_id", "=", identityId)
          .executeTakeFirst();
  if (!row) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_66bec2bd38", { apiValue0: `${kind}` }), 404);

  const blockers: ExplanationReason[] = [];
  const monitored = row.monitored === 1;
  if (!monitored)
    blockers.push({
      code: "not_monitored",
      text: "The item is not monitored, so it is never searched automatically.",
    });
  const preview = await runtime.commands.previewMediaFiles(kind, identityId, db);
  if (kind === "movie") {
    const availability = (await loadMovieAvailability(db, [identityId])).get(identityId);
    if (availability && !availability.available)
      blockers.push({
        code: "not_released",
        text: `${describeMovieAvailability(availability)} ${
          availability.automaticSearch
            ? "It is not listed as wanted until then."
            : "It is not wanted or searched automatically until then."
        }`,
      });
    if (preview.count > 0)
      blockers.push({
        code: "has_files",
        text: `${preview.count} present file(s) already satisfy the item; only upgrades are considered.`,
      });
  }
  blockers.push(...(await sharedBlockers(db, runtime, resourceRef)));

  const representations =
    kind === "movie"
      ? await db
          .selectFrom("movie_representations as r")
          .innerJoin("movie_editions as e", "e.id", "r.edition_id")
          .select(["r.id", "r.slot_key as slot", "r.monitored", "r.status"])
          .where("e.movie_identity_id", "=", identityId)
          .orderBy("r.slot_key")
          .execute()
      : [];
  const presentBySlot = new Map<string, number>();
  if (representations.length) {
    const rows = await db
      .selectFrom("movie_representation_files as rf")
      .innerJoin("file_assets as f", "f.id", "rf.file_asset_id")
      .select(["rf.representation_id as id"])
      .where(
        "rf.representation_id",
        "in",
        representations.map((rep) => rep.id)
      )
      .where("f.missing_since", "is", null)
      .execute();
    for (const file of rows) presentBySlot.set(file.id, (presentBySlot.get(file.id) ?? 0) + 1);
  }

  const lastDecision = await latestDecision(db, resourceRef);
  const searchBlockers = blockers.filter((blocker) => blocker.code !== "has_files");
  return {
    version: 1,
    resourceRef,
    title: row.title,
    monitored: {
      value: monitored,
      reason: monitored
        ? "Monitored: new and upgraded releases are searched according to its profile."
        : "Not monitored: set by an operator or a deletion that stopped monitoring.",
    },
    files: { present: preview.count },
    search: {
      eligible: searchBlockers.length === 0,
      blockers,
    },
    representations: representations.map((rep) => ({
      slot: rep.slot,
      monitored: rep.monitored === 1,
      status: rep.status,
      presentFiles: presentBySlot.get(rep.id) ?? 0,
    })),
    lastDecision,
  };
}

/** Blockers every domain shares: exclusions, deliberate deletions, runtime mode and Observe. */
async function sharedBlockers(
  db: Db,
  runtime: ExplainRuntime,
  resourceRef: string
): Promise<ExplanationReason[]> {
  const blockers: ExplanationReason[] = [];
  // Tombstones are reported separately below, so exclusions are matched without them.
  const exclusion = (
    await new AcquisitionExclusionRepository(db).matcher({ includeTombstones: false })
  ).match({ resourceRef, representationSlot: null });
  if (exclusion)
    blockers.push({
      code: "excluded",
      text: `Excluded from acquisition (${exclusion.kind}): ${exclusion.reason}`,
    });
  const tombstone = await new TombstoneService(db).blockFor(resourceRef, null);
  if (tombstone)
    blockers.push({
      code: "deleted",
      text: `Deliberately deleted earlier (${tombstone.reason}); re-acquisition is blocked until the tombstone is cleared.`,
    });
  const semantics = await runtime.mode.semantics();
  if (!semantics.allowsNewAcquisition)
    blockers.push({
      code: "runtime_mode",
      text: `Runtime mode "${semantics.mode}" pauses new automatic acquisitions.`,
    });
  if ((await runtime.mode.observeStatus()).observe)
    blockers.push({
      code: "observe",
      text: "Observe mode denies every side effect, including downloads.",
    });

  return blockers;
}

/**
 * Music albums are acquired from Soulseek peers: monitoring is effective only when both album and
 * artist are monitored, completeness is per track, and the last decision is the latest Soulseek run.
 */
async function explainAlbum(
  db: Db,
  runtime: ExplainRuntime,
  resourceRef: string,
  identityId: string
): Promise<ResourceExplanation> {
  const row = await db
    .selectFrom("album_groups as a")
    .innerJoin("artists as ar", "ar.identity_id", "a.artist_identity_id")
    .select([
      "a.title",
      "a.monitored as albumMonitored",
      "ar.monitored as artistMonitored",
      "ar.name",
    ])
    .where("a.identity_id", "=", identityId)
    .executeTakeFirst();
  if (!row) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.album_not_found_e12e8d5d9b"), 404);
  const albumMonitored = row.albumMonitored === 1;
  const artistMonitored = row.artistMonitored === 1;
  const blockers: ExplanationReason[] = [];
  if (!albumMonitored)
    blockers.push({
      code: "not_monitored",
      text: "The album is not monitored, so it is never searched automatically.",
    });
  if (!artistMonitored)
    blockers.push({
      code: "artist_not_monitored",
      text: `The artist ${row.name} is not monitored, which pauses automatic searches for all of their albums.`,
    });
  const tracks = await db
    .selectFrom("tracks as t")
    .innerJoin("album_editions as e", "e.id", "t.album_edition_id")
    .select((eb) => [
      "t.id",
      eb
        .exists(
          eb
            .selectFrom("track_file_mappings as m")
            .innerJoin("file_assets as f", "f.id", "m.file_asset_id")
            .select("m.track_id")
            .whereRef("m.track_id", "=", "t.id")
            .where("f.missing_since", "is", null)
        )
        .as("hasFile"),
    ])
    .where("e.album_group_identity_id", "=", identityId)
    .where("e.is_default", "=", 1)
    .execute();
  const withFiles = tracks.filter((t) => Boolean(Number(t.hasFile))).length;
  if (tracks.length > 0 && withFiles === tracks.length)
    blockers.push({
      code: "has_files",
      text: `All ${tracks.length} track(s) have files; replacing them needs an explicit upgrade review.`,
    });
  const slskd = await db
    .selectFrom("integrations")
    .select("id")
    .where("kind", "=", "slskd")
    .where("enabled", "=", 1)
    .executeTakeFirst();
  if (!slskd)
    blockers.push({
      code: "source_unconfigured",
      text: "Music is acquired from Soulseek, and no slskd integration is enabled.",
    });
  blockers.push(...(await sharedBlockers(db, runtime, resourceRef)));

  const recent = await db
    .selectFrom("soulseek_candidate_snapshots")
    .select(["search_id", "captured_at", "decision", "reason", "candidate", "match_evidence"])
    .where("resource_ref", "=", resourceRef)
    .orderBy("captured_at", "desc")
    .limit(100)
    .execute();
  const runOf = (raw: string, searchId: string) => {
    try {
      const value = (JSON.parse(raw) as { runId?: unknown }).runId;
      return typeof value === "string" ? `run:${value}` : `search:${searchId}`;
    } catch {
      return `search:${searchId}`;
    }
  };
  const latestRun = recent[0] ? runOf(recent[0].match_evidence, recent[0].search_id) : null;
  const run = latestRun
    ? recent.filter((r) => runOf(r.match_evidence, r.search_id) === latestRun)
    : [];
  let lastDecision: ResourceExplanation["lastDecision"] = null;
  if (run.length) {
    const winner = run.find((r) => r.decision === "selected");
    let winnerTitle: string | null = null;
    if (winner)
      try {
        const candidate = JSON.parse(winner.candidate) as { username?: unknown; folder?: unknown };
        winnerTitle = `${
          String(candidate.folder ?? "")
            .split(/[\\/]/)
            .filter(Boolean)
            .at(-1) ?? "folder"
        } from ${String(candidate.username ?? "a peer")}`;
      } catch {
        winnerTitle = "a peer folder";
      }
    const counts = new Map<string, number>();
    for (const r of run)
      if (r.decision === "rejected" && r.reason)
        counts.set(r.reason, (counts.get(r.reason) ?? 0) + 1);
    lastDecision = {
      decidedAt: run[0]!.captured_at,
      winnerTitle,
      candidates: run.length,
      rejected: run.filter((r) => r.decision === "rejected").length,
      topRejections: [...counts]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 5)
        .map(([reason, count]) => ({ reason, count })),
    };
  }
  const monitored = albumMonitored && artistMonitored;
  return {
    version: 1,
    resourceRef,
    title: row.title,
    monitored: {
      value: monitored,
      reason: monitored
        ? "Monitored: missing tracks are searched on Soulseek according to the album's music quality policy."
        : "Not monitored: the album or its artist is unmonitored.",
    },
    files: { present: withFiles, expected: tracks.length },
    // Complete albums are not upgraded automatically (replacement is a reviewed flow).
    search: { eligible: blockers.length === 0, blockers },
    representations: [],
    lastDecision,
  };
}

/** The latest release decision recorded for a resource, summarised (indexer-backed domains). */
async function latestDecision(
  db: Db,
  resourceRef: string
): Promise<ResourceExplanation["lastDecision"]> {
  const decision = await db
    .selectFrom("decision_snapshots")
    .select(["decided_at", "winner_title", "candidates"])
    .where("resource_ref", "=", resourceRef)
    .orderBy("decided_at", "desc")
    .limit(1)
    .executeTakeFirst();
  if (!decision) return null;
  let candidates: { rejections?: unknown }[] = [];
  try {
    const parsed: unknown = JSON.parse(decision.candidates);
    if (Array.isArray(parsed)) candidates = parsed as { rejections?: unknown }[];
  } catch {
    /* A malformed historical snapshot still reports when it happened. */
  }
  const counts = new Map<string, number>();
  let rejected = 0;
  for (const candidate of candidates) {
    const reasons = Array.isArray(candidate.rejections)
      ? candidate.rejections.filter((reason): reason is string => typeof reason === "string")
      : [];
    if (reasons.length) rejected++;
    for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return {
    decidedAt: decision.decided_at,
    winnerTitle: decision.winner_title,
    candidates: candidates.length,
    rejected,
    topRejections: [...counts]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 5)
      .map(([reason, count]) => ({ reason, count })),
  };
}

/**
 * Books are wanted per FORMAT: a work is searched when it and its author are monitored and a
 * monitored, supported format target has no present file (a pinned edition must itself be a
 * monitored ebook edition). Each format target is reported as a representation.
 */
async function explainBook(
  db: Db,
  runtime: ExplainRuntime,
  resourceRef: string,
  identityId: string
): Promise<ResourceExplanation> {
  const row = await db
    .selectFrom("works")
    .innerJoin("authors", "authors.identity_id", "works.author_identity_id")
    .select([
      "works.title",
      "works.monitored as workMonitored",
      "authors.monitored as authorMonitored",
      "authors.name",
    ])
    .where("works.identity_id", "=", identityId)
    .executeTakeFirst();
  if (!row) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.book_not_found_d4820fdd45"), 404);
  const workMonitored = row.workMonitored === 1;
  const authorMonitored = row.authorMonitored === 1;
  const blockers: ExplanationReason[] = [];
  if (!workMonitored)
    blockers.push({
      code: "not_monitored",
      text: "The book is not monitored, so it is never searched automatically.",
    });
  if (!authorMonitored)
    blockers.push({
      code: "author_not_monitored",
      text: `The author ${row.name} is not monitored, which pauses automatic searches for all of their books.`,
    });
  const targets = await db
    .selectFrom("book_format_targets as t")
    .leftJoin("book_editions as e", "e.id", "t.edition_id")
    .select([
      "t.id",
      "t.format",
      "t.edition_id",
      "t.monitored",
      "t.state",
      "e.kind as editionKind",
      "e.monitored as editionMonitored",
      "e.work_identity_id as editionWorkId",
    ])
    .where("t.work_identity_id", "=", identityId)
    .orderBy("t.format")
    .orderBy("t.id")
    .execute();
  const assets = await db
    .selectFrom("edition_format_assets as a")
    .innerJoin("book_editions as e", "e.id", "a.edition_id")
    .innerJoin("file_assets as f", "f.id", "a.file_asset_id")
    .select(["a.edition_id", "a.format", "a.file_asset_id"])
    .where("e.work_identity_id", "=", identityId)
    .where("f.missing_since", "is", null)
    .execute();
  const presentFor = (target: (typeof targets)[number]) =>
    new Set(
      assets
        .filter(
          (asset) =>
            asset.format.toLowerCase() === target.format.toLowerCase() &&
            (target.edition_id === null || asset.edition_id === target.edition_id)
        )
        .map((asset) => asset.file_asset_id)
    ).size;
  const supported = new Set<string>(SUPPORTED_FORMATS);
  // Per-target fences exactly as the Hunt applies them: the target's own ref (a pinned edition or
  // the work) with its format as the representation slot.
  const exclusions = await new AcquisitionExclusionRepository(db).matcher({
    includeTombstones: false,
  });
  const tombstones = new TombstoneService(db);
  const representations = [];
  for (const target of targets) {
    const present = presentFor(target);
    const ref = target.edition_id ? `book-edition:${target.edition_id}` : resourceRef;
    const fenced =
      exclusions.match({ resourceRef: ref, representationSlot: target.format }) !== null
        ? "excluded"
        : (await tombstones.blockFor(ref, target.format))
          ? "deleted earlier"
          : null;
    const status =
      present > 0
        ? "present"
        : target.monitored !== 1
          ? "unmonitored"
          : !supported.has(target.format.toLowerCase())
            ? "unsupported format"
            : target.edition_id !== null &&
                (target.editionKind !== "ebook" ||
                  target.editionMonitored !== 1 ||
                  target.editionWorkId !== identityId)
              ? "edition not eligible"
              : fenced
                ? fenced
                : target.state !== "wanted"
                  ? "awaiting re-evaluation"
                  : "wanted";
    representations.push({
      slot: target.edition_id ? `${target.format} (pinned edition)` : target.format,
      monitored: target.monitored === 1,
      status,
      presentFiles: present,
    });
  }
  const wanted = representations.filter((r) => r.status === "wanted").length;
  if (!targets.some((target) => target.monitored === 1))
    blockers.push({
      code: "no_formats",
      text: "No format is monitored for this book, so nothing is wanted.",
    });
  else if (wanted === 0 && representations.some((r) => r.status === "present"))
    blockers.push({
      code: "has_files",
      text: "Every monitored format already has a present file; replacing one needs an explicit upgrade review.",
    });
  else if (wanted === 0)
    blockers.push({
      code: "no_eligible_formats",
      text: "No monitored format can be searched: check unsupported formats and pinned editions below.",
    });
  blockers.push(...(await sharedBlockers(db, runtime, resourceRef)));
  const monitored = workMonitored && authorMonitored;
  return {
    version: 1,
    resourceRef,
    title: row.title,
    monitored: {
      value: monitored,
      reason: monitored
        ? "Monitored: each wanted format is searched on the indexers according to its quality profile."
        : "Not monitored: the book or its author is unmonitored.",
    },
    files: { present: new Set(assets.map((asset) => asset.file_asset_id)).size },
    // Books are never upgraded automatically: only a wanted format makes the work searchable.
    search: { eligible: wanted > 0 && blockers.length === 0, blockers },
    representations,
    lastDecision: await latestDecision(db, resourceRef),
  };
}

/**
 * Audiobook Editions are hunted when the Edition, its work and its author are monitored and the
 * Edition has no representation, import fulfillment or active grab yet (the same admission the
 * Audio Hunt scan uses). Each representation is reported with its present parts.
 */
async function explainAudiobook(
  db: Db,
  runtime: ExplainRuntime,
  resourceRef: string,
  identityId: string
): Promise<ResourceExplanation> {
  const row = await db
    .selectFrom("audiobook_editions as e")
    .innerJoin("works as w", "w.identity_id", "e.work_identity_id")
    .innerJoin("authors as a", "a.identity_id", "w.author_identity_id")
    .select([
      "w.title",
      "e.subtitle",
      "e.monitored as editionMonitored",
      "w.monitored as workMonitored",
      "a.monitored as authorMonitored",
      "a.name",
    ])
    .where("e.identity_id", "=", identityId)
    .executeTakeFirst();
  if (!row) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.audiobook_not_found_eef71c2df2"), 404);
  const blockers: ExplanationReason[] = [];
  if (row.editionMonitored !== 1)
    blockers.push({
      code: "not_monitored",
      text: "This audiobook edition is not monitored, so it is never searched automatically.",
    });
  if (row.workMonitored !== 1)
    blockers.push({
      code: "work_not_monitored",
      text: "The book is not monitored, which pauses automatic searches for its audiobook editions.",
    });
  if (row.authorMonitored !== 1)
    blockers.push({
      code: "author_not_monitored",
      text: `The author ${row.name} is not monitored, which pauses automatic searches for all of their books.`,
    });
  const representations = await db
    .selectFrom("audiobook_representations as r")
    .select((eb) => [
      "r.id",
      "r.kind",
      "r.quality",
      "r.status",
      "r.is_default",
      eb
        .selectFrom("audiobook_parts as p")
        .innerJoin("file_assets as f", "f.id", "p.file_asset_id")
        .select((inner) => inner.fn.countAll<number>().as("n"))
        .whereRef("p.representation_id", "=", "r.id")
        .where("f.missing_since", "is", null)
        .as("presentParts"),
    ])
    .where("r.edition_identity_id", "=", identityId)
    .orderBy("r.is_default", "desc")
    .orderBy("r.id")
    .execute();
  const activeGrab = await db
    .selectFrom("grabs")
    .select("id")
    .where("resource_ref", "=", resourceRef)
    .where("status", "in", [
      "pending",
      "dispatching",
      "dispatch_unknown",
      "reconciliation_required",
      "sent",
      "downloading",
      "completed",
    ])
    .executeTakeFirst();
  const admissibility = await audiobookAcquisitionAdmissibility(db, identityId);
  // Ledger #286: beside a complete copy, a wanted representation wish (alternative or upgrade) is
  // what the Hunt searches; its own admission explains why it is or is not searchable.
  const wish =
    admissibility.kind === "blocked" && admissibility.code === "has_files"
      ? await readOpenAudiobookRepresentationWish(db, identityId).catch(() => null)
      : null;
  const cutoff =
    admissibility.kind === "blocked" && admissibility.code === "has_files"
      ? await evaluateEditionCutoff(db, identityId)
      : null;
  const wishNote = wish
    ? wish.purpose === "upgrade"
      ? `An upgrade (${wish.label}) is wanted beside the current copy: ${wish.reason ?? "below cutoff"}. It is imported as a new representation; the old copy is only retired after review.`
      : `An alternative ${wish.label} representation is wanted beside the current copy; the current copy is not touched.`
    : null;
  if (wish) {
    const alternate = await audiobookAlternateAdmissibility(db, identityId, wish.id);
    if (alternate.kind === "blocked")
      blockers.push({
        code: alternate.code.startsWith("wish_") ? alternate.code : `wish_${alternate.code}`,
        text:
          alternate.code === "wish_filled"
            ? "The wanted representation was already imported; review the edition's representations."
            : alternate.code === "current_incomplete"
              ? "An incomplete representation of this edition needs review before another copy is searched."
              : alternate.code === "import_in_flight"
                ? "An audiobook import for this edition is not settled yet; review it before searching again."
                : alternate.code === "job_history"
                  ? "An audiobook job for this edition is active or ambiguous; the Hunt waits for it."
                  : "The wanted representation is no longer available; reload the edition.",
      });
  } else if (admissibility.kind === "blocked") {
    if (admissibility.code === "has_files")
      blockers.push({
        code: "has_files",
        text:
          cutoff?.state === "unmet"
            ? `The edition already has an audiobook below its quality cutoff (${cutoff.reason}). An audio cutoff Hunt records an upgrade and searches it beside the current copy.`
            : "The edition already has an audiobook; to replace it, delete its files and keep monitoring so it is searched again, or ask for an alternative representation.",
      });
    else if (admissibility.code === "job_history")
      blockers.push({
        code: "job_history",
        text: "Earlier audiobook jobs exist for this edition; the Hunt leaves it to review instead of searching again.",
      });
    else if (admissibility.code === "retired_files_linked")
      blockers.push({
        code: "retired_files_linked",
        text: "A replaced copy of this edition still links a file; review it in the Workbench before searching again.",
      });
    else
      blockers.push({
        code: "import_in_flight",
        text: "An earlier audiobook import for this edition is not settled yet; review it before searching again.",
      });
  }
  if (activeGrab)
    blockers.push({
      code: "in_flight",
      text: "A download for this edition is already in progress or awaiting import review.",
    });
  blockers.push(...(await sharedBlockers(db, runtime, resourceRef)));
  const monitored =
    row.editionMonitored === 1 && row.workMonitored === 1 && row.authorMonitored === 1;
  const presentFiles = representations.reduce((sum, rep) => sum + Number(rep.presentParts ?? 0), 0);
  return {
    version: 1,
    resourceRef,
    title: row.subtitle ? `${row.title}: ${row.subtitle}` : row.title,
    monitored: {
      value: monitored,
      reason: monitored
        ? "Monitored: the edition is searched on the indexers according to its quality profile."
        : "Not monitored: the edition, its book or its author is unmonitored.",
    },
    files: { present: presentFiles },
    // A present audiobook is only searched again for a wanted alternative/upgrade representation.
    search: {
      eligible: blockers.length === 0,
      blockers,
      ...(wishNote ? { note: wishNote } : {}),
    },
    representations: representations.map((rep) => ({
      slot: `${rep.kind}${rep.quality ? ` · ${rep.quality}` : ""}${rep.is_default === 1 ? " (default)" : ""}`,
      monitored: true,
      status: rep.status,
      presentFiles: Number(rep.presentParts ?? 0),
    })),
    lastDecision: await latestDecision(db, resourceRef),
  };
}

/**
 * Comic issues are hunted when the issue and its series are monitored and the issue has no file,
 * or its file went missing while it is still wanted (the Missing campaign's admission).
 */
async function explainComicIssue(
  db: Db,
  runtime: ExplainRuntime,
  resourceRef: string,
  identityId: string
): Promise<ResourceExplanation> {
  const row = await db
    .selectFrom("comic_issues as i")
    .innerJoin("comic_series as s", "s.identity_id", "i.series_identity_id")
    .leftJoin("file_assets as f", "f.id", "i.file_asset_id")
    .select([
      "s.title as seriesTitle",
      "i.issue_identifier",
      "i.title",
      "i.monitored as issueMonitored",
      "s.monitored as seriesMonitored",
      "i.wanted",
      "i.file_asset_id",
      "f.missing_since",
    ])
    .where("i.identity_id", "=", identityId)
    .executeTakeFirst();
  if (!row) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.comic_issue_not_found_efc9c26d84"), 404);
  const blockers: ExplanationReason[] = [];
  if (row.issueMonitored !== 1)
    blockers.push({
      code: "not_monitored",
      text: "The issue is not monitored, so it is never searched automatically.",
    });
  if (row.seriesMonitored !== 1)
    blockers.push({
      code: "series_not_monitored",
      text: "The series is not monitored, which pauses automatic searches for all of its issues.",
    });
  const present = row.file_asset_id !== null && row.missing_since === null;
  if (present)
    blockers.push({
      code: "has_files",
      text: "The issue has a present file; comics are not upgraded automatically.",
    });
  else if (row.file_asset_id !== null && row.wanted !== 1)
    blockers.push({
      code: "missing_needs_review",
      text: "The issue's file went missing; mark it wanted again after reviewing the missing file.",
    });
  blockers.push(...(await sharedBlockers(db, runtime, resourceRef)));
  const monitored = row.issueMonitored === 1 && row.seriesMonitored === 1;
  return {
    version: 1,
    resourceRef,
    title: `${row.seriesTitle} #${row.issue_identifier}${row.title ? ` — ${row.title}` : ""}`,
    monitored: {
      value: monitored,
      reason: monitored
        ? "Monitored: a missing issue is searched on the indexers."
        : "Not monitored: the issue or its series is unmonitored.",
    },
    files: { present: present ? 1 : 0 },
    search: { eligible: blockers.length === 0, blockers },
    representations: [],
    lastDecision: await latestDecision(db, resourceRef),
  };
}

/**
 * Podcast episodes download from the feed's enclosure (no indexer search): an episode is fetched
 * when it and its show are monitored, it has an enclosure and no present file. The last attempt's
 * outcome stands in for a release decision.
 */
async function explainPodcastEpisode(
  db: Db,
  runtime: ExplainRuntime,
  resourceRef: string,
  identityId: string
): Promise<ResourceExplanation> {
  const row = await db
    .selectFrom("podcast_episodes as e")
    .innerJoin("podcast_shows as s", "s.identity_id", "e.show_identity_id")
    .leftJoin("file_assets as f", "f.id", "e.file_asset_id")
    .select([
      "e.title",
      "s.title as showTitle",
      "e.monitored as episodeMonitored",
      "s.monitored as showMonitored",
      "e.enclosure_url",
      "e.file_asset_id",
      "e.wanted",
      "f.missing_since",
      "e.last_attempt_at",
      "e.last_error",
      "e.revision_detected_at",
    ])
    .where("e.identity_id", "=", identityId)
    .executeTakeFirst();
  if (!row) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.podcast_episode_not_found_279913d426"), 404);
  const blockers: ExplanationReason[] = [];
  if (row.episodeMonitored !== 1)
    blockers.push({
      code: "not_monitored",
      text: "The episode is skipped, so it is never downloaded automatically.",
    });
  if (row.showMonitored !== 1)
    blockers.push({
      code: "show_not_monitored",
      text: "The show is not monitored, which pauses downloads for all of its episodes.",
    });
  if (!row.enclosure_url)
    blockers.push({
      code: "no_enclosure",
      text: "The feed lists no audio enclosure for this episode.",
    });
  const present = row.file_asset_id !== null && row.missing_since === null;
  if (present)
    blockers.push({
      code: "has_files",
      text: row.revision_detected_at
        ? "The episode is downloaded; the feed has a revised version waiting for your review."
        : "The episode is downloaded.",
    });
  else if (row.file_asset_id !== null && row.wanted !== 1)
    blockers.push({
      code: "missing_needs_review",
      text: "The episode's file went missing; download it again after reviewing the missing file.",
    });
  blockers.push(...(await sharedBlockers(db, runtime, resourceRef)));
  const monitored = row.episodeMonitored === 1 && row.showMonitored === 1;
  return {
    version: 1,
    resourceRef,
    title: `${row.showTitle}: ${row.title}`,
    monitored: {
      value: monitored,
      reason: monitored
        ? "Monitored: the episode downloads from the feed's enclosure."
        : "Not monitored: the episode is skipped or its show is unmonitored.",
    },
    files: { present: present ? 1 : 0 },
    search: { eligible: blockers.length === 0, blockers },
    representations: [],
    lastDecision: row.last_attempt_at
      ? {
          decidedAt: row.last_attempt_at,
          winnerTitle: row.last_error ? null : "feed enclosure",
          candidates: 1,
          rejected: row.last_error ? 1 : 0,
          // Errors can quote private feed URLs; only the sanitized text leaves the server.
          topRejections: row.last_error
            ? [{ reason: String(sanitizeForEgress(row.last_error).value).slice(0, 200), count: 1 }]
            : [],
        }
      : null,
  };
}

/**
 * Creator/web media is acquired with yt-dlp when a monitored source discovers it (per the source
 * policy) or when an operator acquires it manually; nothing searches for it again later. The
 * explanation therefore reports the media's actual acquisition state: downloaded, in progress,
 * failed (permanently or awaiting a manual retry), not yet published, or not acquired.
 */
async function explainCreatorMedia(
  db: Db,
  runtime: ExplainRuntime,
  resourceRef: string,
  identityId: string
): Promise<ResourceExplanation> {
  const row = await db
    .selectFrom("creator_media as m")
    .leftJoin("creators as c", "c.identity_id", "m.creator_identity_id")
    .leftJoin("file_assets as f", "f.id", "m.file_asset_id")
    .select([
      "m.title",
      "c.name as creatorName",
      "m.monitored",
      "m.live_status",
      "f.id as fileId",
      "f.missing_since",
    ])
    .where("m.identity_id", "=", identityId)
    .executeTakeFirst();
  if (!row) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.creator_media_not_found_bcbc7c1b36"), 404);
  const failure = await db
    .selectFrom("creator_media_failures")
    .select(["permanent", "last_error", "kind"])
    .where("media_identity_id", "=", identityId)
    .executeTakeFirst();
  const pendingVod = await db
    .selectFrom("creator_pending_vods")
    .select(["gave_up_at"])
    .where("media_identity_id", "=", identityId)
    .executeTakeFirst();
  const activeJob = await db
    .selectFrom("jobs")
    .select("id")
    .where("type", "=", "creator.acquire")
    .where("status", "in", ["queued", "running"])
    .where("payload", "like", `%"mediaId":"${identityId}"%`)
    .executeTakeFirst();
  const blockers: ExplanationReason[] = [];
  const present = row.fileId !== null && row.missing_since === null;
  if (present) blockers.push({ code: "has_files", text: "The media is downloaded." });
  else if (activeJob)
    blockers.push({ code: "in_flight", text: "A download for this media is queued or running." });
  else if (pendingVod && pendingVod.gave_up_at === null)
    blockers.push({
      code: "awaiting_final_vod",
      text: "A live stream: it is checked every 30 minutes and its final VOD downloads once the stream has ended.",
    });
  else if (pendingVod)
    blockers.push({
      code: "live_gave_up",
      text: "The stream did not end within 14 days; acquire it manually once the final VOD exists.",
    });
  else if (row.live_status === "is_upcoming" || row.live_status === "is_live")
    blockers.push({
      code: "not_published",
      text: "It is an upcoming or ongoing live stream; acquire it manually once it has ended.",
    });
  else if (failure && Number(failure.permanent) === 1)
    blockers.push({
      code: "permanent_failure",
      text: `The download failed permanently (${failure.kind}); reset the failure to try again.`,
    });
  else if (failure)
    blockers.push({
      code: "failed_retry_manually",
      text: `The last download failed (${failure.kind}); it is not retried automatically, acquire it again manually.`,
    });
  blockers.push({
    code: "discovery_only",
    text: "Creator media downloads when a monitored source discovers it or when acquired manually; it is not searched again later.",
  });
  blockers.push(...(await sharedBlockers(db, runtime, resourceRef)));
  return {
    version: 1,
    resourceRef,
    title: row.creatorName ? `${row.creatorName}: ${row.title}` : row.title,
    monitored: {
      value: row.monitored === 1,
      reason:
        row.monitored === 1
          ? "Monitored: listed in Wanted while it has no downloaded file."
          : "Not monitored: not listed in Wanted.",
    },
    files: { present: present ? 1 : 0 },
    search: { eligible: false, blockers },
    representations: [],
    lastDecision: await latestDecision(db, resourceRef),
  };
}

/**
 * Games are listed as Wanted when monitored without a present edition (file or directory), but no
 * automatic search covers games: acquisition is an interactive search or a manual import.
 */
async function explainGame(
  db: Db,
  runtime: ExplainRuntime,
  resourceRef: string,
  identityId: string
): Promise<ResourceExplanation> {
  const row = await db
    .selectFrom("games")
    .select(["title", "monitored"])
    .where("identity_id", "=", identityId)
    .executeTakeFirst();
  if (!row) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.game_not_found_fecb2267e3"), 404);
  const editions = await db
    .selectFrom("game_editions as e")
    .leftJoin("file_assets as f", "f.id", "e.file_asset_id")
    .select(["f.id as fileId", "e.directory_path", "f.missing_since"])
    .where("e.game_identity_id", "=", identityId)
    .execute();
  const present = editions.filter(
    (edition) =>
      (edition.fileId !== null && edition.missing_since === null) || edition.directory_path !== null
  ).length;
  const blockers: ExplanationReason[] = [];
  if (row.monitored !== 1)
    blockers.push({
      code: "not_monitored",
      text: "The game is not monitored, so it is not listed as wanted.",
    });
  if (present > 0) blockers.push({ code: "has_files", text: "An edition of the game is present." });
  blockers.push({
    code: "manual_acquisition",
    text: "Games are not searched automatically; use interactive search or import an edition manually.",
  });
  blockers.push(...(await sharedBlockers(db, runtime, resourceRef)));
  return {
    version: 1,
    resourceRef,
    title: row.title,
    monitored: {
      value: row.monitored === 1,
      reason:
        row.monitored === 1
          ? "Monitored: listed in Wanted while no edition is present."
          : "Not monitored: the game is not listed in Wanted.",
    },
    files: { present },
    search: { eligible: false, blockers },
    representations: [],
    lastDecision: await latestDecision(db, resourceRef),
  };
}
