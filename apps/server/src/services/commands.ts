import type { ApiMessageDescriptor, LocalizedApplicationMessage } from "@mediarr/contracts/core";
import { successMessage, successDescriptor } from "@mediarr/contracts/success-messages";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { nowIso, type Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { EventLog, JobContext, JobEngine } from "@mediarr/jobs";
import {
  ATTACHMENT_TABLES,
  assertDeletionTargetExclusive,
  lstatSourceIdentity,
  mediaIntegritySourceSnapshot,
  DeletionTargetConflict,
  type AttachmentDomain,
  hasOtherDeletionTargetReferences,
  hasOtherMusicRenditionReferences,
  isWithin,
  lockDeletionFileAsset,
  sameIntegritySource,
  type DeletionTargetWitness,
  type DeletionExecutor,
  type MusicRepresentationRelease,
  type MediaIntegritySourceSnapshot,
  type Recycler,
} from "@mediarr/storage";
import { TombstoneService } from "@mediarr/metadata";
import {
  AcquisitionExclusionRepository,
  withRepresentationWrite,
  setNativeSeriesMonitoring,
  targetResourceRef,
  type MediaTarget,
  type MovieRepository,
  type SeriesRepository,
} from "@mediarr/domain";
import type { MutationGuard } from "./operations.js";
import {
  resolveRepresentationRetentionCandidate,
  type ResolvedRepresentationRetentionCandidate,
} from "./representationLifecycle.js";
import { assertWatchedDownsizeCurrent, watchedDownsizeProofDigest, type WatchedDownsizeProof } from "./watchedDownsize.js";
import { freshPrivacyScope } from "./adultScope.js";
import type { RegisteredRoot } from "@mediarr/storage";

type PresentedDeletionConflict = DeletionTargetConflict & { reasonMessage?: ApiMessageDescriptor | undefined };
const presentedDeletionConflict = (value: LocalizedApplicationMessage): PresentedDeletionConflict =>
  Object.assign(new DeletionTargetConflict(value.message), { reasonMessage: value.displayMessage });

const ATTACHMENT_TABLE = ATTACHMENT_TABLES;
/** Multi-file library entries with a reviewed file-set deletion (TODO 135/136/138/234). */
export type FileSetDomain = "album" | "book" | "audiobook-edition" | "game";

/**
 * C1/B6 — the SINGLE guarded application-command boundary.
 *
 * Every mutating product operation crosses MutationGuard here, so no route (first-party, Servarr
 * compatibility, job, or plugin) may reach destructive infrastructure directly. Compat routes call
 * these exact methods rather than touching `recycleBin`/`engine`/`db` themselves. Under Safe Mode a
 * destructive request becomes plan-only (nothing recycled); under Paused/Maintenance/Drain a new
 * acquisition is not enqueued; under the deny-all (future Observe) profile every side effect is
 * refused. Read/search/analysis are unaffected.
 */
export interface AcquisitionSearchResult {
  enqueued: boolean;
  planOnly: boolean;
  reason: string;
  reasonMessage?: ApiMessageDescriptor | undefined;
  mode: string;
}

/** One reviewed rendition track file (ledger #279): the physical identity the operator reviewed. */
export interface MusicRenditionReviewedFile {
  trackId: string;
  fileId: string;
  expected: {
    path: string;
    deviceId: string;
    inode: string;
    sizeBytes: number;
    mtime: string;
    linkCount: number;
  };
  /** the content snapshot captured at review time; re-checked here and pinned into the journal */
  expectedContent?: MediaIntegritySourceSnapshot;
}

export type MusicRenditionRecyclePurpose = "replace" | "upgrade" | "retire";

export interface MediaDeleteResult {
  status: "removed" | "plan_only" | "reconciliation_required";
  filesRecycled: number;
  stillOnDisk: string[];
  reason: string | null;
  reasonMessage?: ApiMessageDescriptor | undefined;
  planId?: string;
  sharedPreserved?: string[];
  tombstoneId?: string;
}

/**
 * `revision_replaced`: the operator replaces a downloaded episode with the feed's revised
 * enclosure. The file is recycled through the same journal, but the episode stays monitored and
 * wanted and no reacquisition tombstone is recorded, so the revision downloads next.
 */
export type PodcastEpisodeDeletionReason =
  "operator_deleted" | "retention_pruned" | "revision_replaced";

/** The browser receives a queue/preview/review outcome; the destructive result belongs to its durable job. */
export interface RepresentationRetentionRequestResult {
  status: "queued" | "plan_only" | "review_required";
  reason: string | null;
  reasonMessage?: ApiMessageDescriptor | undefined;
  planId?: string;
  jobId?: string;
  sharedPreserved?: string[];
}

/** Stored in the durable job row only after the target and the journal plan have both been reviewed. */
export interface RepresentationRetentionJobInput {
  planId: string;
  target: ResolvedRepresentationRetentionCandidate;
  createdBy: string | null;
  watchedDownsize?: WatchedDownsizeProof;
}

export interface RepresentationRetentionJobResult {
  status: "retired" | "review_required";
  reason: string | null;
  planId: string;
  tombstoneId?: string;
  replayed?: boolean;
}

interface MediaDeletionTombstone {
  resourceRef: string;
  identityId: string;
  title: string;
  year: number | null;
  representationSlot: string | null;
  detail: string;
  createdBy: string | null;
}

export interface MediaDeleteOptions {
  deleteFiles: boolean;
  representationSlot?: string | null;
  /** Optional adapter detail; the tombstone is still persisted by this command boundary. */
  tombstoneDetail?: string | null;
  createdBy?: string | null;
  /** Re-checked immediately before any entity or file effect (and inside its transaction). */
  authorize?: (db: Db) => Promise<void>;
  /** The reviewed present-file set; a different current set refuses instead of acting on it. */
  expectedFileIds?: readonly string[];
}

export interface CommandDeps {
  retentionRoots?: () => RegisteredRoot[];
  db: Db;
  guard: MutationGuard;
  guardForDatabase: (db: Db) => MutationGuard;
  engine: JobEngine;
  events: EventLog;
  recycleBin: Recycler;
  movies: MovieRepository;
  series: SeriesRepository;
  tombstones: TombstoneService;
  deletion: DeletionExecutor;
}

function sameRetentionTarget(
  expected: ResolvedRepresentationRetentionCandidate,
  current: ResolvedRepresentationRetentionCandidate
): boolean {
  return (
    expected.profileId === current.profileId &&
    expected.fileAssetId === current.fileAssetId &&
    expected.path === current.path &&
    expected.kind === current.kind &&
    expected.identityId === current.identityId &&
    expected.representationId === current.representationId &&
    expected.slotKey === current.slotKey &&
    expected.resourceRef === current.resourceRef
  );
}

/** A known post-recycle Media Truth conflict; it is safe to stop for operator review. */
class RetentionFinalizationConflict extends Error {
  constructor() {
    super("reviewed representation mapping changed before retention finalization");
    this.name = "RetentionFinalizationConflict";
  }
}

export class CommandService {
  constructor(private readonly deps: CommandDeps) {}

  /**
   * Request acquisition (a Servarr *Search command, or add-with-search). New acquisition is gated by
   * the mutation guard: Paused/Maintenance/Drain and the deny-all profile suppress the enqueue.
   *
   * V3-C3 — takes a typed {@link MediaTarget}. Its representation slot (a persona's own slot) is carried
   * DURABLY into the acquire.search job payload so the search is representation-scoped and the grab is
   * tagged with the representation; it is never re-derived downstream from quality/root/filename/persona.
   */
  async requestAcquisitionSearch(
    target: MediaTarget,
    correlationId: string,
    op = "compat.search"
  ): Promise<AcquisitionSearchResult> {
    const resourceRef = targetResourceRef(target);
    const exclusion = await new AcquisitionExclusionRepository(this.deps.db).find({
      resourceRef,
      representationSlot: target.representationSlot ?? null,
    });
    if (exclusion) {
      const reason = `acquisition blocked by ${exclusion.kind} ${exclusion.id} (${exclusion.reason})`;
      await this.deps.events.append("acquire.suppressed", {
        correlationId,
        resourceRef,
        payload: { op, reason, exclusionId: exclusion.id, scopeType: exclusion.scopeType },
      });
      return { enqueued: false, planOnly: false, reason, mode: "normal", reasonMessage: successDescriptor(exclusion.kind === "exclusion" ? "successMessage.command.exclusion" : "successMessage.command.tombstone", { apiValue0: exclusion.id, apiValue1: exclusion.reason }) };
    }
    const tombstone = await this.deps.tombstones.blockFor(resourceRef, target.representationSlot);
    if (tombstone) {
      const reason = `reacquisition blocked by deletion tombstone ${tombstone.id} (${tombstone.reason})`;
      await this.deps.events.append("acquire.suppressed", {
        correlationId,
        resourceRef,
        payload: {
          op,
          reason,
          tombstoneId: tombstone.id,
          representationSlot: target.representationSlot ?? null,
        },
      });
      return { enqueued: false, planOnly: false, reason, mode: "normal", reasonMessage: successDescriptor("successMessage.command.reacquisitionTombstone", { apiValue0: tombstone.id, apiValue1: tombstone.reason }) };
    }
    const decision = await this.deps.guard.authorize(op, "acquire");
    if (!decision.allowed) {
      await this.deps.events.append("mutation.suppressed", {
        correlationId,
        resourceRef,
        payload: { op, mode: decision.mode, reason: decision.reason },
      });
      return {
        enqueued: false,
        planOnly: decision.planOnly,
        reason: decision.reason,
        ...(decision.reasonMessage ? { reasonMessage: decision.reasonMessage } : {}),
        mode: decision.mode,
      };
    }
    await this.deps.engine.enqueue(
      "acquire.search",
      {
        resourceRef,
        ...(target.representationSlot != null
          ? { representationSlot: target.representationSlot }
          : {}),
      },
      { correlationId }
    );
    return { enqueued: true, planOnly: false, reason: "queued", reasonMessage: successDescriptor("successMessage.command.queued"), mode: decision.mode };
  }

  /**
   * V3-M13 — the PRODUCT ingress for Soulseek/slskd music acquisition. A first-party route calls this;
   * the acquire is gated by the mutation guard (Paused/Maintenance/Drain/deny-all suppress it) and, on
   * allow, enqueues the durable `soulseek.acquire` job (which the JobEngine admits through the
   * ResourceGovernor and re-authorizes at execution). Routes never call runtime.soulseek directly.
   */
  async requestMusicAcquisition(
    albumIdentityId: string,
    correlationId: string
  ): Promise<AcquisitionSearchResult & { jobId?: string }> {
    const resourceRef = `album:${albumIdentityId}`;
    const exclusion = await new AcquisitionExclusionRepository(this.deps.db).find({ resourceRef });
    if (exclusion) {
      const reason = `acquisition blocked by ${exclusion.kind} ${exclusion.id} (${exclusion.reason})`;
      await this.deps.events.append("acquire.suppressed", {
        correlationId,
        resourceRef,
        payload: {
          op: "music.acquire",
          reason,
          exclusionId: exclusion.id,
          scopeType: exclusion.scopeType,
        },
      });
      return { enqueued: false, planOnly: false, reason, mode: "normal", reasonMessage: successDescriptor(exclusion.kind === "exclusion" ? "successMessage.command.exclusion" : "successMessage.command.tombstone", { apiValue0: exclusion.id, apiValue1: exclusion.reason }) };
    }
    const decision = await this.deps.guard.authorize("music.acquire", "acquire");
    if (!decision.allowed) {
      await this.deps.events.append("mutation.suppressed", {
        correlationId,
        resourceRef,
        payload: { op: "music.acquire", mode: decision.mode, reason: decision.reason },
      });
      return {
        enqueued: false,
        planOnly: decision.planOnly,
        reason: decision.reason,
        ...(decision.reasonMessage ? { reasonMessage: decision.reasonMessage } : {}),
        mode: decision.mode,
      };
    }
    const { id: jobId, mode } = await withRepresentationWrite(this.deps.db, async (trx) => {
      const guard = this.deps.guardForDatabase(trx);
      const current = await guard.authorize("music.acquire", "acquire");
      if (!current.allowed)
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.music_acquisition_is_disabled_in_e7d1268bbf"),
          503
        );
      const queued = await this.deps.engine.enqueueInTransaction(
        trx,
        "soulseek.acquire",
        { albumIdentityId },
        { resourceRef, correlationId, idempotencyKey: `soulseek:${albumIdentityId}` }
      );
      if (!(await guard.authorize("music.acquire", "acquire")).allowed)
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.music_acquisition_is_disabled_in_e7d1268bbf"),
          503
        );
      return { ...queued, mode: current.mode };
    });
    return { enqueued: true, planOnly: false, reason: "queued", reasonMessage: successDescriptor("successMessage.command.queued"), mode, jobId };
  }

  /**
   * Remove a movie, optionally recycling its files. `representationSlot` (V3-C3): when set on a
   * multi-representation movie, ONLY that representation's files are removed and the movie entity +
   * other representations (e.g. HD) are preserved — so deleting through the Radarr-4K persona never
   * touches the HD file.
   */
  async deleteMovie(
    identityId: string,
    opts: MediaDeleteOptions,
    correlationId: string
  ): Promise<MediaDeleteResult> {
    const movie = await this.deps.db
      .selectFrom("movies")
      .select(["title", "year"])
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    const tombstone: MediaDeletionTombstone = {
      resourceRef: `movie:${identityId}`,
      identityId,
      title: movie?.title ?? identityId,
      year: movie?.year ?? null,
      representationSlot: opts.representationSlot ?? null,
      detail:
        opts.tombstoneDetail?.trim() ||
        (opts.representationSlot
          ? `Deleted through ${opts.representationSlot} representation`
          : "Deleted through movie compatibility API"),
      createdBy: opts.createdBy ?? null,
    };
    if (opts.representationSlot) {
      return this.#deleteMovieRepresentation(
        identityId,
        opts.representationSlot,
        opts.deleteFiles,
        correlationId,
        tombstone
      );
    }
    const files = opts.deleteFiles ? await this.#presentMediaFiles("movie", identityId) : [];
    // Only a delete that recycles files has a reviewed file set to protect.
    const refused = opts.deleteFiles
      ? await this.#refuseUnreviewedOrShared("movie", identityId, files, opts)
      : null;
    if (refused) return refused;
    return this.#deleteMedia({
      authorize: opts.authorize,
      kind: "movie",
      identityId,
      deleteFiles: opts.deleteFiles,
      files,
      correlationId,
      tombstone,
      removeEntity: async () => {
        const editions = await this.deps.db
          .selectFrom("movie_editions")
          .select("id")
          .where("movie_identity_id", "=", identityId)
          .execute();
        if (editions.length > 0) {
          await this.deps.db
            .deleteFrom("movie_edition_files")
            .where(
              "edition_id",
              "in",
              editions.map((e) => e.id)
            )
            .execute();
        }
        await this.deps.db
          .deleteFrom("movie_editions")
          .where("movie_identity_id", "=", identityId)
          .execute();
        // Release the provider ids: a later add (UI, Seerr, donor sync) must create the film again
        // instead of resolving to this identity, which no longer has a library row. The identity row
        // stays for history, and the deletion tombstone still fences list re-adds by title.
        await this.deps.db.deleteFrom("external_aliases").where("identity_id", "=", identityId).execute();
        await this.deps.db.deleteFrom("movies").where("identity_id", "=", identityId).execute();
      },
    });
  }

  /**
   * Remove a series, optionally recycling its files. `representationSlot` (C3/H6): when set on a
   * multi-representation series, ONLY that representation's files are removed and the series entity +
   * other representations are preserved — so deleting through the UHD persona never touches HD.
   */
  async deleteSeries(
    identityId: string,
    opts: MediaDeleteOptions,
    correlationId: string
  ): Promise<MediaDeleteResult> {
    const series = await this.deps.db
      .selectFrom("series")
      .select(["title", "year"])
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    const tombstone: MediaDeletionTombstone = {
      resourceRef: `series:${identityId}`,
      identityId,
      title: series?.title ?? identityId,
      year: series?.year ?? null,
      representationSlot: opts.representationSlot ?? null,
      detail:
        opts.tombstoneDetail?.trim() ||
        (opts.representationSlot
          ? `Deleted through ${opts.representationSlot} representation`
          : "Deleted through series compatibility API"),
      createdBy: opts.createdBy ?? null,
    };
    if (opts.representationSlot) {
      return this.#deleteSeriesRepresentation(
        identityId,
        opts.representationSlot,
        opts.deleteFiles,
        correlationId,
        tombstone
      );
    }
    const files = opts.deleteFiles ? await this.#presentMediaFiles("series", identityId) : [];
    // Only a delete that recycles files has a reviewed file set to protect.
    const refused = opts.deleteFiles
      ? await this.#refuseUnreviewedOrShared("series", identityId, files, opts)
      : null;
    if (refused) return refused;
    return this.#deleteMedia({
      authorize: opts.authorize,
      kind: "series",
      identityId,
      deleteFiles: opts.deleteFiles,
      files,
      correlationId,
      tombstone,
      removeEntity: async () => {
        // Subqueries, not id lists: a long-running series has thousands of episodes, more than a
        // statement may bind.
        const seriesEpisodes = this.deps.db
          .selectFrom("episodes")
          .select("identity_id")
          .where("series_identity_id", "=", identityId);
        await this.deps.db
          .deleteFrom("episode_file_mappings")
          .where("episode_identity_id", "in", seriesEpisodes)
          .execute();
        // Release the provider ids of the series and its episodes so the series can be added again
        // (see deleteMovie); the identities themselves stay for history.
        await this.deps.db
          .deleteFrom("external_aliases")
          .where((eb) =>
            eb.or([eb("identity_id", "=", identityId), eb("identity_id", "in", seriesEpisodes)])
          )
          .execute();
        await this.deps.db
          .deleteFrom("episodes")
          .where("series_identity_id", "=", identityId)
          .execute();
        await this.deps.db
          .deleteFrom("seasons")
          .where("series_identity_id", "=", identityId)
          .execute();
        await this.deps.db.deleteFrom("series").where("identity_id", "=", identityId).execute();
      },
    });
  }

  /**
   * Remove one podcast episode file through the same deletion journal as movie/series media.
   * The episode row remains in the catalogue, but the deliberate operator action is recorded as
   * a tombstone so a queued monitor/manual retry cannot silently bring the file back.
   */
  async deletePodcastEpisodeFile(
    episodeId: string,
    input: {
      file: { id: string; path: string };
      showId?: string;
      title: string;
      createdBy?: string | null;
      reason?: PodcastEpisodeDeletionReason;
    },
    correlationId: string
  ): Promise<MediaDeleteResult> {
    const resourceRef = `podcast-episode:${episodeId}`;
    const deletionReason = input.reason ?? "operator_deleted";
    const association = await this.deps.db
      .selectFrom("podcast_episodes")
      .select("show_identity_id")
      .where("identity_id", "=", episodeId)
      .where("file_asset_id", "=", input.file.id)
      .executeTakeFirst();
    if (
      !association ||
      (input.showId !== undefined && association.show_identity_id !== input.showId)
    )
      return {
        status: "reconciliation_required",
        filesRecycled: 0,
        stillOnDisk: [input.file.path],
        reason: "Reviewed podcast attachment changed; review the file again.",
        reasonMessage: successDescriptor("successMessage.commandRefusal.e64e5ed0a9"),
      };
    const targetWitness: DeletionTargetWitness = {
      kind: "podcast-episode",
      episodeId,
      showId: association.show_identity_id,
      fileAssetId: input.file.id,
    };
    const result = await this.#executeDeletion({
      targetWitness,
      resourceRef,
      op: "podcast.episode.delete",
      files: [input.file],
      reason:
        deletionReason === "retention_pruned"
          ? `podcast retention: ${input.title}`
          : deletionReason === "revision_replaced"
            ? `podcast episode replaced by its revised enclosure: ${input.title}`
            : `podcast episode removed by operator: ${input.title}`,
      correlationId,
    });
    if (result.status !== "removed") return result;

    const preserved = result.sharedPreserved?.includes(input.file.path) ?? false;
    const now = nowIso();
    const replacing = deletionReason === "revision_replaced";
    let tombstoneId: string | undefined;
    try {
      tombstoneId = await this.deps.db.transaction().execute(async (trx) => {
        if (!preserved && (await hasOtherDeletionTargetReferences(trx, targetWitness))) {
          throw presentedDeletionConflict(successMessage("successMessage.commandRefusal.fc9b4373a3"));
        }
        const detached = await trx
          .updateTable("podcast_episodes")
          .set({
            file_asset_id: null,
            // A revision replacement keeps monitoring and re-wants the episode.
            ...(replacing ? { wanted: 1 } : { wanted: 0, monitored: 0 }),
            revision_detected_at: null,
            revision_previous_url: null,
            revision_previous_length: null,
            updated_at: now,
          })
          .where("identity_id", "=", episodeId)
          .where("show_identity_id", "=", targetWitness.showId)
          .where("file_asset_id", "=", input.file.id)
          // An operator's concurrent "Keep this version" wins over the replacement.
          .$if(replacing, (query) => query.where("revision_detected_at", "is not", null))
          .executeTakeFirst();
        if (detached.numUpdatedRows !== 1n) {
          throw presentedDeletionConflict(successMessage("successMessage.commandRefusal.cb1bc44523"));
        }
        // A shared owner kept the physical file alive; only a successfully recycled private file
        // becomes missing in Media Truth.
        if (!preserved) {
          await trx
            .updateTable("file_assets")
            .set({ missing_since: now, updated_at: now })
            .where("id", "=", input.file.id)
            .execute();
        }
        if (replacing) return undefined;
        // The conditional detach and reacquisition fence commit together, including shared bytes.
        return new TombstoneService(trx).record({
          resourceRef,
          identityId: episodeId,
          title: input.title,
          reason: deletionReason,
          detail:
            deletionReason === "retention_pruned"
              ? "Podcast episode file pruned by the configured retention policy"
              : "Podcast episode file removed by operator",
          createdBy: input.createdBy ?? null,
        });
      });
    } catch (error) {
      if (!(error instanceof DeletionTargetConflict)) throw error;
      if (result.planId) await this.deps.deletion.markNeedsReview(result.planId, error.message);
      return {
        ...result,
        status: "reconciliation_required",
        reason: error.message,
        stillOnDisk: result.sharedPreserved ?? [],
      };
    }
    if (result.planId) await this.deps.deletion.finalize(result.planId);
    await this.deps.events.append("podcast.episode.deleted", {
      correlationId,
      resourceRef,
      payload: {
        file: input.file.path,
        planId: result.planId ?? null,
        tombstoneId: tombstoneId ?? null,
        reason: deletionReason,
        sharedPreserved: result.sharedPreserved ?? [],
      },
    });
    return { ...result, ...(tombstoneId ? { tombstoneId } : {}) };
  }

  /** Present attached file of a single-file entry (creator media item, comic issue), path-free. */
  // ---- multi-file domains (master TODO 135/136/138/234) ----------------------------------------
  // A music album, a book Work, an audiobook edition and a game own their files through several
  // link rows. A file-set deletion recycles exactly the reviewed set through the journal, only when
  // every link to those files belongs to this entry (a shared file refuses instead of guessing),
  // then detaches the links; stopping monitoring also records the re-acquisition tombstone.

  /** This entry's links to present files: the distinct files and the link count per table. */
  async #fileSetOwnership(
    domain: FileSetDomain,
    identityId: string,
    db: Db
  ): Promise<{ files: { id: string; path: string }[]; ownLinks: Map<string, number> }> {
    const own: { table: string; id: string }[] = [];
    const push = (table: string, rows: { id: string | null }[]) => {
      for (const row of rows) if (row.id) own.push({ table, id: row.id });
    };
    if (domain === "album") {
      push(
        "track_file_mappings",
        await db
          .selectFrom("track_file_mappings as m")
          .innerJoin("tracks as t", "t.id", "m.track_id")
          .innerJoin("album_editions as e", "e.id", "t.album_edition_id")
          .select("m.file_asset_id as id")
          .where("e.album_group_identity_id", "=", identityId)
          .execute()
      );
      push(
        "music_representation_files",
        await db
          .selectFrom("music_representation_files as f")
          .innerJoin("album_editions as e", "e.id", "f.edition_id")
          .select("f.file_asset_id as id")
          .where("e.album_group_identity_id", "=", identityId)
          .execute()
      );
      push(
        "music_file_assignments",
        await db
          .selectFrom("music_file_assignments")
          .select("file_asset_id as id")
          .where("album_identity_id", "=", identityId)
          .execute()
      );
    } else if (domain === "book") {
      push(
        "edition_format_assets",
        await db
          .selectFrom("edition_format_assets as a")
          .innerJoin("book_editions as e", "e.id", "a.edition_id")
          .select("a.file_asset_id as id")
          .where("e.work_identity_id", "=", identityId)
          .execute()
      );
    } else if (domain === "audiobook-edition") {
      push(
        "audiobook_parts",
        await db
          .selectFrom("audiobook_parts as p")
          .innerJoin("audiobook_representations as r", "r.id", "p.representation_id")
          .select("p.file_asset_id as id")
          .where("r.edition_identity_id", "=", identityId)
          .execute()
      );
    } else {
      push(
        "game_editions",
        await db
          .selectFrom("game_editions")
          .select("file_asset_id as id")
          .where("game_identity_id", "=", identityId)
          .execute()
      );
    }
    const ids = [...new Set(own.map((link) => link.id))];
    if (domain === "audiobook-edition") {
      // the sidecars (metadata.opf, desc.txt, cover) this edition's imports journaled into its
      // book folder are its files too, but no part references them
      const placed = await db
        .selectFrom("audiobook_import_fulfillments as f")
        .innerJoin("file_operations as op", "op.plan_id", "f.plan_id")
        .innerJoin("file_assets as a", "a.path", "op.target_path")
        .select(["a.id", "a.device_id", "a.inode", "a.size_bytes", "op.expected"])
        .where("f.edition_identity_id", "=", identityId)
        .where("f.status", "=", "completed")
        .where("op.kind", "in", ["place", "hardlink", "reflink"])
        .where("op.state", "=", "done")
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom("audiobook_parts as p")
                .select("p.id")
                .whereRef("p.file_asset_id", "=", "a.id")
            )
          )
        )
        .execute();
      // a path is not ownership: the asset must still be the exact object this edition's import
      // placed (its journal receipt), never whatever later took the same path
      const receiptMatches = (row: (typeof placed)[number]) => {
        try {
          const receipt = (
            JSON.parse(row.expected) as {
              targetReceipt?: { deviceId?: unknown; inode?: unknown; sizeBytes?: unknown };
            }
          ).targetReceipt;
          return (
            !!receipt &&
            row.device_id !== null &&
            row.inode !== null &&
            String(receipt.deviceId) === row.device_id &&
            String(receipt.inode) === row.inode &&
            Number(receipt.sizeBytes) === Number(row.size_bytes)
          );
        } catch {
          return false;
        }
      };
      const sidecars = placed.filter(receiptMatches);
      for (const row of sidecars) if (!ids.includes(row.id)) ids.push(row.id);
    }
    const files = ids.length
      ? await db
          .selectFrom("file_assets")
          .select(["id", "path"])
          .where("id", "in", ids)
          .where("missing_since", "is", null)
          .orderBy("id")
          .execute()
      : [];
    const present = new Set(files.map((file) => file.id));
    const ownLinks = new Map<string, number>();
    for (const link of own)
      if (present.has(link.id)) ownLinks.set(link.table, (ownLinks.get(link.table) ?? 0) + 1);
    return { files, ownLinks };
  }

  /**
   * Why an entry cannot be removed right now (TODO 138), or null. An album with rendition import
   * receipts, a Work shared with audiobook editions or anything with an import or transfer still in
   * flight is refused rather than cascading through it.
   */
  async fileSetRemovalBlockerView(
    domain: FileSetDomain,
    identityId: string,
    db: Db = this.deps.db
  ): Promise<LocalizedApplicationMessage | null> {
    if (domain === "album") {
      const transfer = await db
        .selectFrom("soulseek_transfers")
        .select("id")
        .where("album_identity_id", "=", identityId)
        .where("state", "not in", ["imported", "failed"])
        .executeTakeFirst();
      if (transfer)
        return successMessage("successMessage.blocker.soulseekActive");
      const pending = await db
        .selectFrom("music_import_fulfillments as f")
        .innerJoin("album_editions as e", "e.id", "f.edition_id")
        .select("f.plan_id")
        .where("e.album_group_identity_id", "=", identityId)
        .where("f.status", "=", "pending")
        .executeTakeFirst();
      if (pending) return successMessage("successMessage.blocker.albumImport");
      // rendition imports are an append-only receipt chain anchored on the album's tracks
      const receipt = await db
        .selectFrom("music_rendition_imports as r")
        .innerJoin("album_editions as e", "e.id", "r.edition_id")
        .select("r.plan_id")
        .where("e.album_group_identity_id", "=", identityId)
        .executeTakeFirst();
      if (receipt)
        return successMessage("successMessage.blocker.extraRendition");
    }
    if (domain === "book") {
      const audiobook = await db
        .selectFrom("audiobook_editions")
        .select("identity_id")
        .where("work_identity_id", "=", identityId)
        .executeTakeFirst();
      if (audiobook)
        return successMessage("successMessage.blocker.audiobookEditions");
      const pending = await db
        .selectFrom("book_import_fulfillments as f")
        .innerJoin("book_editions as e", "e.id", "f.edition_id")
        .select("f.plan_id")
        .where("e.work_identity_id", "=", identityId)
        .where("f.status", "=", "pending")
        .executeTakeFirst();
      if (pending) return successMessage("successMessage.blocker.bookImport");
    }
    if (domain === "audiobook-edition") {
      const pending =
        (await db
          .selectFrom("audiobook_import_fulfillments")
          .select("edition_identity_id")
          .where("edition_identity_id", "=", identityId)
          .where("status", "=", "pending")
          .executeTakeFirst()) ??
        (await db
          .selectFrom("audiobook_acquisition_intents")
          .select("edition_identity_id")
          .where("edition_identity_id", "=", identityId)
          .where("status", "in", ["pending", "journaled"])
          .executeTakeFirst());
      if (pending)
        return successMessage("successMessage.blocker.audioImportOrAcquisition");
    }
    return null;
  }

  /** Existing authority consumers retain their raw reason contract. */
  async fileSetRemovalBlocker(domain: FileSetDomain, identityId: string, db: Db = this.deps.db): Promise<string | null> {
    return (await this.fileSetRemovalBlockerView(domain, identityId, db))?.message ?? null;
  }

  /**
   * Ledger #286: the files ONE audiobook representation owns — its present part files plus the
   * sidecars its own completed import journaled into its folder, each bound to that placement
   * receipt (a path alone is never ownership).
   */
  async audiobookRepresentationFiles(
    editionId: string,
    representationId: string,
    db: Db = this.deps.db
  ): Promise<{ files: { id: string; path: string }[]; ownLinks: Map<string, number> }> {
    const parts = await db
      .selectFrom("audiobook_parts as p")
      .innerJoin("audiobook_representations as r", "r.id", "p.representation_id")
      .select("p.file_asset_id as id")
      .where("r.id", "=", representationId)
      .where("r.edition_identity_id", "=", editionId)
      .where("p.file_asset_id", "is not", null)
      .execute();
    const ids = [...new Set(parts.map((row) => row.id!))];
    const placed = await db
      .selectFrom("audiobook_import_fulfillments as f")
      .innerJoin("file_operations as op", "op.plan_id", "f.plan_id")
      .innerJoin("file_assets as a", "a.path", "op.target_path")
      .select(["a.id", "a.device_id", "a.inode", "a.size_bytes", "op.expected"])
      .where("f.edition_identity_id", "=", editionId)
      .where("f.representation_id", "=", representationId)
      .where("f.status", "=", "completed")
      .where("op.kind", "in", ["place", "hardlink", "reflink"])
      .where("op.state", "=", "done")
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("audiobook_parts as p")
              .select("p.id")
              .whereRef("p.file_asset_id", "=", "a.id")
          )
        )
      )
      .execute();
    for (const row of placed) {
      let matches = false;
      try {
        const receipt = (
          JSON.parse(row.expected) as {
            targetReceipt?: { deviceId?: unknown; inode?: unknown; sizeBytes?: unknown };
          }
        ).targetReceipt;
        matches =
          !!receipt &&
          row.device_id !== null &&
          row.inode !== null &&
          String(receipt.deviceId) === row.device_id &&
          String(receipt.inode) === row.inode &&
          Number(receipt.sizeBytes) === Number(row.size_bytes);
      } catch {
        matches = false;
      }
      if (matches && !ids.includes(row.id)) ids.push(row.id);
    }
    const files = ids.length
      ? await db
          .selectFrom("file_assets")
          .select(["id", "path"])
          .where("id", "in", ids)
          .where("missing_since", "is", null)
          .orderBy("id")
          .execute()
      : [];
    const present = new Set(files.map((file) => file.id));
    const ownLinks = new Map<string, number>([
      ["audiobook_parts", parts.filter((row) => present.has(row.id!)).length],
    ]);
    return { files, ownLinks };
  }

  /**
   * Ledger #286: why ONE representation of this edition cannot be retired right now, or null. An
   * import or acquisition that can still place files blocks (a pending intent whose grab failed or
   * was abandoned cannot), and so does another unsettled retirement of the same edition.
   */
  async audiobookRetirementBlockerView(
    editionId: string,
    db: Db = this.deps.db,
    ownRepresentationId?: string
  ): Promise<LocalizedApplicationMessage | null> {
    const pending = await db
      .selectFrom("audiobook_import_fulfillments")
      .select("plan_id")
      .where("edition_identity_id", "=", editionId)
      .where("status", "=", "pending")
      .executeTakeFirst();
    if (pending) return successMessage("successMessage.retirement.importPending");
    const acquiring = await db
      .selectFrom("audiobook_acquisition_intents as i")
      .leftJoin("grabs as g", "g.id", "i.grab_id")
      .select("i.grab_id")
      .where("i.edition_identity_id", "=", editionId)
      .where((eb) =>
        eb.or([
          eb("i.status", "=", "journaled"),
          eb.and([
            eb("i.status", "=", "pending"),
            eb.or([eb("g.status", "is", null), eb("g.status", "not in", ["failed", "abandoned"])]),
          ]),
        ])
      )
      .executeTakeFirst();
    if (acquiring) return successMessage("successMessage.retirement.acquisitionPending");
    let open = db
      .selectFrom("audiobook_representation_retirements")
      .select("representation_id")
      .where("edition_identity_id", "=", editionId)
      .where("state", "in", ["retiring", "review"]);
    if (ownRepresentationId) open = open.where("representation_id", "<>", ownRepresentationId);
    if (await open.executeTakeFirst())
      return successMessage("successMessage.retirement.otherPending");
    return null;
  }

  /** Authority callers keep the original raw reason contract. */
  async audiobookRetirementBlocker(editionId: string, db: Db = this.deps.db, ownRepresentationId?: string): Promise<string | null> {
    return (await this.audiobookRetirementBlockerView(editionId, db, ownRepresentationId))?.message ?? null;
  }

  async #settleAudiobookRetirement(
    representationId: string,
    state: "retired" | "review" | null,
    detail: { planId?: string | undefined; reason?: string | null } = {}
  ): Promise<void> {
    if (state === null) {
      await this.deps.db
        .deleteFrom("audiobook_representation_retirements")
        .where("representation_id", "=", representationId)
        .where("state", "=", "retiring")
        .execute();
      return;
    }
    await this.deps.db
      .updateTable("audiobook_representation_retirements")
      .set({
        state,
        plan_id: detail.planId ?? null,
        reason: detail.reason ?? null,
        updated_at: nowIso(),
      })
      .where("representation_id", "=", representationId)
      .where("state", "in", ["retiring", "review"])
      .execute();
  }

  /**
   * Ledger #286 — reviewed retirement of ONE superseded audiobook representation (an upgrade's old
   * copy, or one of two copies). It is never an overwrite: the caller pinned the exact reviewed
   * content of every file, the journal recycles them all-or-nothing, and only then are this
   * representation's own part links detached and the representation retired (history kept). The
   * edition stays monitored and satisfied by the named replacement, which becomes the default when
   * the retired copy was the default. No tombstone: nothing is unwanted.
   *
   * A durable `retiring` marker is recorded under the edition lock BEFORE the journal runs; while it
   * (or a `review` marker) exists no other copy of the edition can be retired, so two concurrent
   * retirements naming each other as replacement can never recycle both copies.
   */
  async retireAudiobookRepresentation(
    input: {
      editionId: string;
      representationId: string;
      replacementRepresentationId: string;
      expectedFileIds: readonly string[];
      expectedContent: Record<string, MediaIntegritySourceSnapshot>;
      title: string;
      authorize: (db: Db) => Promise<void>;
      createdBy?: string | null;
    },
    correlationId: string
  ): Promise<MediaDeleteResult> {
    const resourceRef = `audiobook-edition:${input.editionId}`;
    const refuse = (value: string | LocalizedApplicationMessage, stillOnDisk: string[] = []): MediaDeleteResult => ({
      status: "reconciliation_required",
      filesRecycled: 0,
      stillOnDisk,
      reason: typeof value === "string" ? value : value.message,
      ...(typeof value !== "string" && value.displayMessage ? { reasonMessage: value.displayMessage } : {}),
    });
    if (input.representationId === input.replacementRepresentationId)
      return refuse(successMessage("successMessage.retirement.selfReplacement"));
    const blocker = await this.audiobookRetirementBlockerView(input.editionId);
    if (blocker) return refuse(blocker);
    const filled = async (db: Db, id: string) =>
      Boolean(
        await db
          .selectFrom("audiobook_representations")
          .select("id")
          .where("id", "=", id)
          .where("edition_identity_id", "=", input.editionId)
          .where("status", "=", "filled")
          .executeTakeFirst()
      );
    if (
      !(await filled(this.deps.db, input.representationId)) ||
      !(await filled(this.deps.db, input.replacementRepresentationId))
    )
      return refuse(successMessage("successMessage.retirement.representationChanged"));
    const { files, ownLinks } = await this.audiobookRepresentationFiles(
      input.editionId,
      input.representationId
    );
    if (
      files.length === 0 ||
      input.expectedFileIds.length !== files.length ||
      files.some((file) => !input.expectedFileIds.includes(file.id)) ||
      Object.keys(input.expectedContent).length !== files.length ||
      files.some((file) => !input.expectedContent[file.id])
    )
      return refuse(
        successMessage("successMessage.retirement.filesChanged"),
        files.map((file) => file.path)
      );
    if (
      await this.#fileSetShared(
        files.map((file) => file.id),
        ownLinks,
        this.deps.db
      )
    )
      return refuse(
        successMessage("successMessage.retirement.sharedFile"),
        files.map((file) => file.path)
      );
    // claim the edition's one retirement slot durably before any filesystem effect
    try {
      await this.deps.db.transaction().execute(async (trx) => {
        await input.authorize(trx);
        await this.#lockFileSetParents("audiobook-edition", input.editionId, trx);
        const late = await this.audiobookRetirementBlockerView(input.editionId, trx);
        if (late) throw presentedDeletionConflict(late);
        if (
          !(await filled(trx, input.representationId)) ||
          !(await filled(trx, input.replacementRepresentationId))
        )
          throw presentedDeletionConflict(successMessage("successMessage.retirement.representationChanged"));
        const stamp = nowIso();
        await trx
          .insertInto("audiobook_representation_retirements")
          .values({
            representation_id: input.representationId,
            edition_identity_id: input.editionId,
            replacement_representation_id: input.replacementRepresentationId,
            state: "retiring",
            plan_id: null,
            reason: null,
            created_by: input.createdBy ?? null,
            created_at: stamp,
            updated_at: stamp,
          })
          .execute();
        await input.authorize(trx);
      });
    } catch (error) {
      if (error instanceof DeletionTargetConflict) return refuse({ message: error.message, displayMessage: (error as PresentedDeletionConflict).reasonMessage });
      // the unique open-retirement index refused a concurrent claim
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        /^(SQLITE_CONSTRAINT|23505)/.test(String(error.code))
      )
        return refuse(successMessage("successMessage.retirement.concurrent"));
      throw error;
    }
    let result: MediaDeleteResult;
    try {
      result = await this.#executeDeletion({
        expectedContent: input.expectedContent,
        requireExclusive: true,
        resourceRef,
        op: "audiobook-edition.representation.retire",
        files,
        reason: `superseded audiobook representation retired after review: ${input.title}`,
        correlationId,
        context: {
          representationId: input.representationId,
          replacementRepresentationId: input.replacementRepresentationId,
        },
      });
    } catch (error) {
      await this.#settleAudiobookRetirement(input.representationId, "review", {
        reason: "The deletion journal failed; review the edition before retiring again",
      });
      throw error;
    }
    const recycled = (
      await this.deps.db
        .selectFrom("file_assets")
        .select("id")
        .where(
          "id",
          "in",
          files.map((file) => file.id)
        )
        .where("missing_since", "is not", null)
        .execute()
    ).map((row) => row.id);
    if (result.status !== "removed") {
      // nothing moved (Safe Mode plan, refused plan): release the claim; anything else is review
      if (recycled.length === 0 && result.filesRecycled === 0)
        await this.#settleAudiobookRetirement(input.representationId, null);
      else
        await this.#settleAudiobookRetirement(input.representationId, "review", {
          planId: result.planId,
          reason: result.reason,
        });
      return result;
    }
    if (
      recycled.length !== files.length ||
      result.filesRecycled !== files.length ||
      (result.sharedPreserved?.length ?? 0) > 0
    ) {
      const reason =
        "Not every file of the representation was exclusively recycled, so Mediarr kept it filled for review.";
      if (result.planId) await this.deps.deletion.markNeedsReview(result.planId, reason);
      await this.#settleAudiobookRetirement(input.representationId, "review", {
        planId: result.planId,
        reason,
      });
      return {
        ...result,
        status: "reconciliation_required",
        filesRecycled: recycled.length,
        stillOnDisk: result.sharedPreserved ?? [],
        reason,
        reasonMessage: successMessage("successMessage.retirement.partiallyRecycled").displayMessage,
      };
    }
    try {
      await this.deps.db.transaction().execute(async (trx) => {
        await input.authorize(trx);
        await this.#lockFileSetParents("audiobook-edition", input.editionId, trx);
        const late = await this.audiobookRetirementBlockerView(
          input.editionId,
          trx,
          input.representationId
        );
        if (late) throw presentedDeletionConflict(late);
        if (!(await filled(trx, input.replacementRepresentationId)))
          throw presentedDeletionConflict(successMessage("successMessage.retirement.replacementChangedAfterRecycle"));
        const retiring = await trx
          .selectFrom("audiobook_representations")
          .select("is_default")
          .where("id", "=", input.representationId)
          .where("edition_identity_id", "=", input.editionId)
          .where("status", "=", "filled")
          .executeTakeFirst();
        if (!retiring)
          throw presentedDeletionConflict(successMessage("successMessage.retirement.changedAfterRecycle"));
        // only this representation's own part links go (recycled, or already found missing)
        await trx
          .updateTable("audiobook_parts")
          .set({ file_asset_id: null, status: "missing" })
          .where("representation_id", "=", input.representationId)
          .where((eb) =>
            eb.or([
              eb("file_asset_id", "in", recycled),
              eb(
                "file_asset_id",
                "in",
                eb.selectFrom("file_assets").select("id").where("missing_since", "is not", null)
              ),
            ])
          )
          .execute();
        const stillLinked = await trx
          .selectFrom("audiobook_parts")
          .select("id")
          .where("representation_id", "=", input.representationId)
          .where("file_asset_id", "is not", null)
          .executeTakeFirst();
        if (stillLinked)
          throw presentedDeletionConflict(successMessage("successMessage.commandRefusal.eabefba5ab"));
        await trx
          .updateTable("audiobook_representations")
          .set({ status: "retired", is_default: 0, updated_at: nowIso() })
          .where("id", "=", input.representationId)
          .execute();
        if (retiring.is_default === 1)
          await trx
            .updateTable("audiobook_representations")
            .set({ is_default: 1, updated_at: nowIso() })
            .where("id", "=", input.replacementRepresentationId)
            .execute();
        if (await this.#fileSetShared(recycled, new Map(), trx))
          throw presentedDeletionConflict(successMessage("successMessage.commandRefusal.8f69d58059"));
        const settled = await trx
          .updateTable("audiobook_representation_retirements")
          .set({ state: "retired", plan_id: result.planId ?? null, updated_at: nowIso() })
          .where("representation_id", "=", input.representationId)
          .where("state", "=", "retiring")
          .executeTakeFirst();
        if (Number(settled.numUpdatedRows) !== 1)
          throw presentedDeletionConflict(successMessage("successMessage.retirement.claimChanged"));
      });
    } catch (error) {
      const reason =
        error instanceof DeletionTargetConflict
          ? error.message
          : "Recording the representation retirement failed after the files were recycled; review the edition";
      if (result.planId) await this.deps.deletion.markNeedsReview(result.planId, reason);
      await this.#settleAudiobookRetirement(input.representationId, "review", {
        planId: result.planId,
        reason,
      });
      if (error instanceof DeletionTargetConflict)
        return { ...result, status: "reconciliation_required", reason: error.message, reasonMessage: (error as PresentedDeletionConflict).reasonMessage };
      throw error;
    }
    if (result.planId) await this.deps.deletion.finalize(result.planId);
    await this.deps.events.append("audiobook-edition.representation.retired", {
      correlationId,
      resourceRef,
      payload: {
        planId: result.planId ?? null,
        representationId: input.representationId,
        replacementRepresentationId: input.replacementRepresentationId,
        filesRecycled: recycled.length,
        createdBy: input.createdBy ?? null,
      },
    });
    return result;
  }

  /** No-op updates that serialize with the music/book admission paths' parent-row locks. */
  async #lockFileSetParents(domain: FileSetDomain, identityId: string, trx: Db): Promise<void> {
    if (domain === "album") {
      await trx
        .updateTable("album_groups")
        .set((eb) => ({ monitored: eb.ref("monitored") }))
        .where("identity_id", "=", identityId)
        .execute();
      await trx
        .updateTable("album_editions")
        .set((eb) => ({ disc_count: eb.ref("disc_count") }))
        .where("album_group_identity_id", "=", identityId)
        .execute();
    } else if (domain === "book") {
      await trx
        .updateTable("works")
        .set((eb) => ({ monitored: eb.ref("monitored") }))
        .where("identity_id", "=", identityId)
        .execute();
      await trx
        .updateTable("book_editions")
        .set((eb) => ({ monitored: eb.ref("monitored") }))
        .where("work_identity_id", "=", identityId)
        .execute();
    } else if (domain === "audiobook-edition") {
      await trx
        .updateTable("audiobook_editions")
        .set((eb) => ({ monitored: eb.ref("monitored") }))
        .where("identity_id", "=", identityId)
        .execute();
    }
  }

  /** Path-free preview of the files a file-set deletion would recycle. */
  async previewFileSet(domain: FileSetDomain, identityId: string, db: Db = this.deps.db) {
    const { files } = await this.#fileSetOwnership(domain, identityId, db);
    const sizes = files.length
      ? await db
          .selectFrom("file_assets")
          .select(["id", "size_bytes"])
          .where(
            "id",
            "in",
            files.map((file) => file.id)
          )
          .execute()
      : [];
    return {
      fileIds: files.map((file) => file.id),
      count: files.length,
      totalBytes: sizes.reduce((sum, row) => sum + Number(row.size_bytes ?? 0), 0),
    };
  }

  /** True when any of these files is linked to something other than this entry. */
  async #fileSetShared(fileIds: string[], ownLinks: Map<string, number>, db: Db): Promise<boolean> {
    if (fileIds.length === 0) return false;
    const tables = [
      "movie_edition_files",
      "movie_representation_files",
      "movie_file_assignments",
      "series_file_assignments",
      "episode_file_mappings",
      "episode_representation_files",
      "track_file_mappings",
      "music_file_assignments",
      "music_representation_files",
      "edition_format_assets",
      "audiobook_parts",
      "comic_issues",
      "creator_media",
      "manga_chapters",
      "game_editions",
      "videos",
      "course_lessons",
      "adult_scenes",
      "podcast_episodes",
      "periodical_issues",
    ] as const;
    for (const table of tables) {
      const row = await db
        .selectFrom(table as "game_editions")
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .where("file_asset_id", "in", fileIds)
        .executeTakeFirst();
      if (Number(row?.n ?? 0) > (ownLinks.get(table) ?? 0)) return true;
    }
    return false;
  }

  /**
   * Reviewed replacement, step one (TODO 279): recycle the ONE present file of ONE track through
   * the deletion journal and detach only that track's own links, so the track is wanted again and
   * the normal acquisition path fills it. The caller binds the operator's review to the file's
   * identity; here the on-disk device/inode must still be the reviewed ones, the file may belong to
   * nothing else, and the album stays monitored (no tombstone: re-acquisition is the point).
   */
  async recycleMusicTrackFile(
    input: {
      albumId: string;
      editionId: string;
      trackId: string;
      fileId: string;
      /** the reviewed physical identity; all of it must still describe the file on disk */
      expected: {
        path: string;
        deviceId: string;
        inode: string;
        sizeBytes: number;
        mtime: string;
        linkCount: number;
      };
      title: string;
      authorize?: (db: Db) => Promise<void>;
    },
    correlationId: string
  ): Promise<MediaDeleteResult> {
    const resourceRef = `album:${input.albumId}`;
    const refuse = (value: string | LocalizedApplicationMessage): MediaDeleteResult => ({
      status: "reconciliation_required",
      filesRecycled: 0,
      stillOnDisk: [input.expected.path],
      reason: typeof value === "string" ? value : value.message,
      ...(typeof value !== "string" && value.displayMessage ? { reasonMessage: value.displayMessage } : {}),
    });
    const file = await this.deps.db
      .selectFrom("file_assets")
      .select(["id", "path", "missing_since"])
      .where("id", "=", input.fileId)
      .executeTakeFirst();
    if (!file || file.missing_since !== null || file.path !== input.expected.path)
      return refuse(successMessage("successMessage.commandRefusal.f578f8aaed"));
    // the journal re-checks this witness (the track still owns the file, nothing else uses it)
    // under the file lock when it admits the recycle, not only here
    const targetWitness: DeletionTargetWitness = {
      kind: "music-track",
      albumId: input.albumId,
      editionId: input.editionId,
      trackId: input.trackId,
      fileAssetId: file.id,
    };
    try {
      await assertDeletionTargetExclusive(this.deps.db, targetWitness);
    } catch (error) {
      if (error instanceof DeletionTargetConflict) return refuse({ message: error.message, displayMessage: (error as PresentedDeletionConflict).reasonMessage });
      throw error;
    }
    // the reviewed physical identity must still be the file on disk (a file id can be reused when
    // a file is recreated, so size, mtime and links count too); the snapshot taken here is pinned
    // into the journal, which re-checks it immediately before recycling
    const live = await lstatSourceIdentity(file.path).catch(() => null);
    const snapshot =
      live?.type === "file"
        ? await mediaIntegritySourceSnapshot(file.path).catch(() => null)
        : null;
    if (
      !snapshot ||
      snapshot.deviceId !== input.expected.deviceId ||
      snapshot.inode !== input.expected.inode ||
      snapshot.sizeBytes !== input.expected.sizeBytes ||
      snapshot.mtime !== input.expected.mtime ||
      snapshot.linkCount !== input.expected.linkCount
    )
      return refuse(successMessage("successMessage.commandRefusal.2fa8a413cd"));
    await input.authorize?.(this.deps.db);
    const result = await this.#executeDeletion({
      targetWitness,
      expectedContent: { [file.id]: snapshot },
      resourceRef,
      op: "album.track.replace",
      files: [{ id: file.id, path: file.path }],
      reason: `track file replaced on request: ${input.title}`,
      correlationId,
      context: { trackId: input.trackId, editionId: input.editionId },
    });
    if (result.status !== "removed") return result;
    const recycled = await this.deps.db
      .selectFrom("file_assets")
      .select("id")
      .where("id", "=", file.id)
      .where("missing_since", "is not", null)
      .executeTakeFirst();
    if (!recycled || result.filesRecycled !== 1) {
      // the journal completed without recycling this file (preserved as shared): nothing changed
      if (result.planId)
        await this.deps.deletion.markNeedsReview(
          result.planId,
          "The track file was preserved instead of recycled; review the track"
        );
      return {
        ...result,
        status: "reconciliation_required",
        reason: "The track file was kept; review it",
        reasonMessage: successDescriptor("successMessage.commandRefusal.db7f0764e8"),
      };
    }
    try {
      await this.deps.db.transaction().execute(async (trx) => {
        // only this track's own link rows go
        await trx
          .deleteFrom("track_file_mappings")
          .where("file_asset_id", "=", file.id)
          .where("track_id", "=", input.trackId)
          .execute();
        await trx
          .deleteFrom("music_file_assignments")
          .where("file_asset_id", "=", file.id)
          .where("album_identity_id", "=", input.albumId)
          .where("edition_id", "=", input.editionId)
          .execute();
      });
      if (result.planId) await this.deps.deletion.finalize(result.planId);
    } catch (error) {
      if (result.planId)
        await this.deps.deletion.markNeedsReview(
          result.planId,
          error instanceof DeletionTargetConflict
            ? error.message
            : "Completing the track file replacement failed; review the track"
        );
      if (error instanceof DeletionTargetConflict)
        return { ...result, status: "reconciliation_required", reason: error.message, reasonMessage: (error as PresentedDeletionConflict).reasonMessage };
      throw error;
    }
    await this.deps.events.append("album.track.file_recycled", {
      correlationId,
      resourceRef,
      payload: {
        planId: result.planId ?? null,
        trackId: input.trackId,
        editionId: input.editionId,
      },
    });
    return result;
  }

  /**
   * Ledger #279: reconcile release grants a crash or an unexpected error left `active`. Only grants
   * older than `staleAfterMs` are touched, so a live replacement is never raced:
   * - its plan never got created, or the plan is review work / cancelled / never executed → the
   *   grant is revoked (the ownership hold returns; nothing on disk changes);
   * - the plan recycled every released file (all its operations done, every file recorded missing)
   *   but the mapping removal did not commit → exactly those mappings are removed, the grant is
   *   consumed and the plan finalized, idempotently;
   * - anything else (a partially executed plan) → revoked and the plan marked for review.
   */
  async reconcileMusicRenditionReleases(
    options: { now?: Date; staleAfterMs?: number } = {}
  ): Promise<{ revoked: number; consumed: number }> {
    const db = this.deps.db;
    const cutoff = new Date(
      (options.now ?? new Date()).getTime() - (options.staleAfterMs ?? 60 * 60_000)
    ).toISOString();
    const grants = await db
      .selectFrom("music_representation_release_grants")
      .selectAll()
      .where("status", "=", "active")
      .where("created_at", "<", cutoff)
      .orderBy("created_at")
      .limit(100)
      .execute();
    let revoked = 0,
      consumed = 0;
    const close = async (id: string, status: "consumed" | "revoked", reason: string | null, trx = db) =>
      Number(
        (
          await trx
            .updateTable("music_representation_release_grants")
            .set({ status, reason, closed_at: nowIso() })
            .where("id", "=", id)
            .where("status", "=", "active")
            .executeTakeFirst()
        ).numUpdatedRows
      );
    for (const grant of grants) {
      const plan = await db
        .selectFrom("import_plans")
        .select(["status"])
        .where("id", "=", grant.plan_id)
        .executeTakeFirst();
      if (!plan || (plan.status !== "executing" && plan.status !== "completed")) {
        revoked += await close(
          grant.id,
          "revoked",
          plan ? `reconciled: plan ${plan.status}` : "reconciled: deletion plan was never created"
        );
        continue;
      }
      const files = await db
        .selectFrom("music_representation_release_files")
        .selectAll()
        .where("grant_id", "=", grant.id)
        .execute();
      const operations = await db
        .selectFrom("file_operations")
        .select(["state", "expected"])
        .where("plan_id", "=", grant.plan_id)
        .execute();
      const done = new Set<string>();
      for (const operation of operations) {
        if (operation.state !== "done") continue;
        try {
          const expected = JSON.parse(operation.expected) as { fileAssetId?: unknown };
          if (typeof expected.fileAssetId === "string") done.add(expected.fileAssetId);
        } catch {
          /* a malformed operation is never proof of a recycle */
        }
      }
      const missing = files.length
        ? await db
            .selectFrom("file_assets")
            .select("id")
            .where(
              "id",
              "in",
              files.map((file) => file.file_asset_id)
            )
            .where("missing_since", "is not", null)
            .execute()
        : [];
      const complete =
        files.length > 0 &&
        operations.length === files.length &&
        operations.every((operation) => operation.state === "done") &&
        files.every((file) => done.has(file.file_asset_id)) &&
        missing.length === files.length;
      if (!complete) {
        const reason = "reconciled: the rendition removal stopped part-way; review the deletion plan";
        if (plan.status === "executing") await this.deps.deletion.markNeedsReview(grant.plan_id, reason);
        revoked += await close(grant.id, "revoked", reason);
        continue;
      }
      // finishing is a metadata write after the recycle already happened; deny-all defers it
      if (!(await this.deps.guard.authorize("album.rendition.reconcile", "mutate")).allowed) continue;
      try {
        await db.transaction().execute(async (trx) => {
          await this.#lockFileSetParents("album", grant.album_id, trx);
          for (const file of files)
            await trx
              .deleteFrom("music_representation_files")
              .where("representation_id", "=", file.representation_id)
              .where("track_id", "=", file.track_id)
              .where("file_asset_id", "=", file.file_asset_id)
              .execute();
          consumed += await close(grant.id, "consumed", "reconciled after an interrupted removal", trx);
        });
        if (plan.status !== "completed") await this.deps.deletion.finalize(grant.plan_id);
      } catch {
        await this.deps.deletion.markNeedsReview(
          grant.plan_id,
          "reconciled: completing the interrupted rendition removal failed; review the slot"
        );
      }
    }
    return { revoked, consumed };
  }

  /**
   * Why one rendition slot's files cannot be recycled right now (ledger #279), or null: an active
   * Soulseek transfer for the album, or a pending music import for the edition, could still bind
   * into the slot while the journal runs.
   */
  async musicRenditionRemovalBlockerView(
    albumId: string,
    editionId: string,
    db: Db = this.deps.db
  ): Promise<LocalizedApplicationMessage | null> {
    const transfer = await db
      .selectFrom("soulseek_transfers")
      .select("id")
      .where("album_identity_id", "=", albumId)
      .where("state", "not in", ["imported", "failed"])
      .executeTakeFirst();
    if (transfer)
      return successMessage("successMessage.blocker.soulseekActive");
    const pending = await db
      .selectFrom("music_import_fulfillments")
      .select("plan_id")
      .where("edition_id", "=", editionId)
      .where("status", "=", "pending")
      .executeTakeFirst();
    if (pending) return successMessage("successMessage.blocker.editionMusicImport");
    return null;
  }

  /** Existing authority consumers retain their raw reason contract. */
  async musicRenditionRemovalBlocker(albumId: string, editionId: string, db: Db = this.deps.db): Promise<string | null> {
    return (await this.musicRenditionRemovalBlockerView(albumId, editionId, db))?.message ?? null;
  }

  /**
   * Reviewed per-slot replacement, upgrade or retirement of Music rendition track files (ledger
   * #279, #42). The prepared `music_representation_files` mappings are ownership HOLDS in the
   * deletion journal; this is the only path that lifts them, and only for exactly the reviewed files
   * of exactly one journaled plan:
   *
   * 1. every file must still be the reviewed mapping of this slot (album → edition → slot → track →
   *    file), present, inside the slot's root folder, used by nothing else, and the bytes on disk
   *    must still be the reviewed identity (device, inode, size, mtime, links; content snapshot);
   * 2. a release grant is recorded for a pre-allocated plan id, listing each released mapping with
   *    its reviewed physical identity; the journal passes it to every claim check of that plan and
   *    re-checks exclusivity under the file lock when it admits each recycle;
   * 3. the plan is all-or-nothing (`requireExclusive`): a shared or ambiguous file recycles nothing;
   * 4. only when every file was recycled are exactly those mappings removed and the grant consumed;
   *    otherwise the grant is revoked (the hold returns) and the plan is review work.
   *
   * Replacement/upgrade leaves the slot prepared with the tracks unmapped, so the desired-rendition
   * acquisition fills them through the normal import path; retirement leaves the slot empty. The
   * bytes go to the recycle bin; nothing is overwritten in place.
   */
  async recycleMusicRenditionFiles(
    input: {
      albumId: string;
      editionId: string;
      representationId: string;
      purpose: MusicRenditionRecyclePurpose;
      files: MusicRenditionReviewedFile[];
      title: string;
      createdBy?: string | null;
      authorize?: (db: Db) => Promise<void>;
    },
    correlationId: string
  ): Promise<MediaDeleteResult> {
    const resourceRef = `album:${input.albumId}`;
    const refuse = (value: string | LocalizedApplicationMessage): MediaDeleteResult => ({
      status: "reconciliation_required",
      filesRecycled: 0,
      stillOnDisk: input.files.map((file) => file.expected.path),
      reason: typeof value === "string" ? value : value.message,
      ...(typeof value !== "string" && value.displayMessage ? { reasonMessage: value.displayMessage } : {}),
    });
    const db = this.deps.db;
    if (
      !input.files.length ||
      new Set(input.files.map((file) => file.trackId)).size !== input.files.length ||
      new Set(input.files.map((file) => file.fileId)).size !== input.files.length
    )
      return refuse(successMessage("successMessage.commandRefusal.e68630781c"));
    const slot = await db
      .selectFrom("music_representations as r")
      .innerJoin("album_editions as e", "e.id", "r.edition_id")
      .innerJoin("root_folders as root", "root.id", "r.root_folder_id")
      .select(["r.id", "root.path as rootPath", "root.domain as rootDomain"])
      .where("r.id", "=", input.representationId)
      .where("r.edition_id", "=", input.editionId)
      .where("e.album_group_identity_id", "=", input.albumId)
      .executeTakeFirst();
    if (!slot || slot.rootDomain !== "music")
      return refuse(successMessage("successMessage.commandRefusal.c4dc572204"));
    const blocker = await this.musicRenditionRemovalBlockerView(input.albumId, input.editionId);
    if (blocker) return refuse(blocker);
    if (input.purpose === "retire") {
      // a rendition retires as a whole: the reviewed set is exactly every mapping of the slot
      const mapped = await db
        .selectFrom("music_representation_files")
        .select("file_asset_id")
        .where("representation_id", "=", input.representationId)
        .execute();
      const reviewed = new Set(input.files.map((file) => file.fileId));
      if (mapped.length !== reviewed.size || mapped.some((row) => !reviewed.has(row.file_asset_id)))
        return refuse(successMessage("successMessage.commandRefusal.6334fbd931"));
    }
    const expectedContent: Record<string, MediaIntegritySourceSnapshot> = {};
    const planned: { id: string; path: string }[] = [];
    for (const file of input.files) {
      const row = await db
        .selectFrom("music_representation_files as m")
        .innerJoin("file_assets as f", "f.id", "m.file_asset_id")
        .select([
          "f.id",
          "f.path",
          "f.missing_since",
          "f.device_id",
          "f.inode",
          "f.size_bytes",
          "f.mtime",
        ])
        .where("m.representation_id", "=", input.representationId)
        .where("m.edition_id", "=", input.editionId)
        .where("m.track_id", "=", file.trackId)
        .where("m.file_asset_id", "=", file.fileId)
        .executeTakeFirst();
      if (
        !row ||
        row.missing_since !== null ||
        row.path !== file.expected.path ||
        row.device_id !== file.expected.deviceId ||
        row.inode !== file.expected.inode ||
        Number(row.size_bytes) !== file.expected.sizeBytes ||
        // the release binds the recorded mtime too: a file row the scan has not refreshed is held
        row.mtime !== file.expected.mtime
      )
        return refuse(successMessage("successMessage.commandRefusal.f25d06c535"));
      if (!isWithin(path.resolve(slot.rootPath), path.resolve(row.path)))
        return refuse(successMessage("successMessage.commandRefusal.46aaf81a6a"));
      if (
        await hasOtherMusicRenditionReferences(db, {
          representationId: input.representationId,
          trackId: file.trackId,
          fileAssetId: file.fileId,
        })
      )
        return refuse(
          successMessage("successMessage.commandRefusal.a16ea4fa5f")
        );
      const live = await lstatSourceIdentity(row.path).catch(() => null);
      const snapshot =
        live?.type === "file" ? await mediaIntegritySourceSnapshot(row.path).catch(() => null) : null;
      if (
        !snapshot ||
        snapshot.deviceId !== file.expected.deviceId ||
        snapshot.inode !== file.expected.inode ||
        snapshot.sizeBytes !== file.expected.sizeBytes ||
        snapshot.mtime !== file.expected.mtime ||
        snapshot.linkCount !== file.expected.linkCount ||
        (file.expectedContent && !sameIntegritySource(snapshot, file.expectedContent))
      )
        return refuse(successMessage("successMessage.commandRefusal.eb0b4e8d62"));
      expectedContent[row.id] = file.expectedContent ?? snapshot;
      planned.push({ id: row.id, path: row.path });
    }
    await input.authorize?.(db);
    const release: MusicRepresentationRelease = { grantId: randomUUID(), planId: randomUUID() };
    const createdAt = nowIso();
    try {
      await db.transaction().execute(async (trx) => {
        for (const id of [...input.files.map((file) => file.fileId)].sort())
          await lockDeletionFileAsset(trx, id);
        await trx
          .insertInto("music_representation_release_grants")
          .values({
            id: release.grantId,
            plan_id: release.planId,
            album_id: input.albumId,
            edition_id: input.editionId,
            representation_id: input.representationId,
            purpose: input.purpose,
            status: "active",
            reason: null,
            created_by: input.createdBy ?? null,
            created_at: createdAt,
            closed_at: null,
          })
          .execute();
        for (const file of input.files) {
          // the mapping must still exist under the file lock when its release is recorded
          const mapped = await trx
            .selectFrom("music_representation_files")
            .select("file_asset_id")
            .where("representation_id", "=", input.representationId)
            .where("track_id", "=", file.trackId)
            .where("file_asset_id", "=", file.fileId)
            .executeTakeFirst();
          if (!mapped) throw presentedDeletionConflict(successMessage("successMessage.commandRefusal.56da1a50da"));
          await trx
            .insertInto("music_representation_release_files")
            .values({
              grant_id: release.grantId,
              representation_id: input.representationId,
              track_id: file.trackId,
              file_asset_id: file.fileId,
              path: file.expected.path,
              device_id: file.expected.deviceId,
              inode: file.expected.inode,
              size_bytes: file.expected.sizeBytes,
              mtime: file.expected.mtime,
            })
            .execute();
        }
      });
    } catch (error) {
      if (error instanceof DeletionTargetConflict) return refuse({ message: error.message, displayMessage: (error as PresentedDeletionConflict).reasonMessage });
      throw error;
    }
    const closeGrant = async (status: "consumed" | "revoked", reason: string | null, trx = db) => {
      await trx
        .updateTable("music_representation_release_grants")
        .set({ status, reason, closed_at: nowIso() })
        .where("id", "=", release.grantId)
        .where("status", "=", "active")
        .execute();
    };
    const verb = input.purpose === "retire" ? "retired" : "replaced";
    const result = await this.#executeDeletion({
      expectedContent,
      requireExclusive: true,
      representationRelease: release,
      resourceRef,
      op: input.purpose === "retire" ? "album.rendition.retire" : "album.rendition.replace",
      files: planned,
      reason: `rendition files ${verb} on review: ${input.title}`,
      correlationId,
      context: {
        editionId: input.editionId,
        representationId: input.representationId,
        purpose: input.purpose,
      },
    });
    if (result.status !== "removed") {
      // the hold returns: nothing else may act on this release
      await closeGrant("revoked", result.reason ?? result.status);
      return result;
    }
    const recycled = await db
      .selectFrom("file_assets")
      .select("id")
      .where(
        "id",
        "in",
        planned.map((file) => file.id)
      )
      .where("missing_since", "is not", null)
      .execute();
    if (recycled.length !== planned.length || result.filesRecycled !== planned.length) {
      const reason =
        "Not every reviewed rendition file was exclusively recycled, so Mediarr kept every mapping for review.";
      if (result.planId) await this.deps.deletion.markNeedsReview(result.planId, reason);
      await closeGrant("revoked", reason);
      return { ...result, status: "reconciliation_required", reason,
        reasonMessage: successDescriptor("successMessage.commandRefusal.21763c2d47") };
    }
    try {
      await db.transaction().execute(async (trx) => {
        await input.authorize?.(trx);
        // an import admitted while the journal ran must not be stranded
        await this.#lockFileSetParents("album", input.albumId, trx);
        const late = await this.musicRenditionRemovalBlockerView(input.albumId, input.editionId, trx);
        if (late) throw presentedDeletionConflict(late);
        for (const file of input.files)
          await trx
            .deleteFrom("music_representation_files")
            .where("representation_id", "=", input.representationId)
            .where("edition_id", "=", input.editionId)
            .where("track_id", "=", file.trackId)
            .where("file_asset_id", "=", file.fileId)
            .execute();
        await closeGrant("consumed", null, trx);
      });
      if (result.planId) await this.deps.deletion.finalize(result.planId);
    } catch (error) {
      const reason =
        error instanceof DeletionTargetConflict
          ? error.message
          : "Completing the rendition file removal failed; review the slot";
      if (result.planId) await this.deps.deletion.markNeedsReview(result.planId, reason);
      await closeGrant("revoked", reason);
      if (error instanceof DeletionTargetConflict)
        return { ...result, status: "reconciliation_required", reason,
        reasonMessage: (error instanceof DeletionTargetConflict ? (error as PresentedDeletionConflict).reasonMessage : successDescriptor("successMessage.commandRefusal.cb2adce076")) };
      throw error;
    }
    await this.deps.events.append(
      input.purpose === "retire" ? "album.rendition.retired" : "album.rendition.files_recycled",
      {
        correlationId,
        resourceRef,
        payload: {
          planId: result.planId ?? null,
          editionId: input.editionId,
          representationId: input.representationId,
          purpose: input.purpose,
          trackIds: input.files.map((file) => file.trackId),
        },
      }
    );
    return result;
  }

  /**
   * Recycle an album's / Work's / audiobook edition's / game's present files (keep or stop
   * monitoring), or remove a game entirely. Safe Mode returns plan_only.
   */
  async recycleFileSet(
    domain: FileSetDomain,
    identityId: string,
    opts: {
      stopMonitoring: boolean;
      /** remove the entry itself (games only); deleteFiles recycles its files first */
      removeEntry?: { deleteFiles: boolean } | undefined;
      title: string;
      authorize?: (db: Db) => Promise<void>;
      expectedFileIds?: readonly string[];
      createdBy?: string | null;
      /**
       * Managed retention (ledger #42). The caller has re-verified every file's reviewed stat
       * identity (device, inode, size, mtime, links) against the disk and passes the content
       * snapshots it captured then; the journal re-checks them immediately before recycling. The
       * removal blockers (imports/acquisitions in flight, a Work shared with audiobook editions)
       * apply before planning and again under the parent locks at finalization, and anything short
       * of an exclusive recycle of every file becomes review work (no unmonitor, no tombstone).
       */
      retention?: { expectedContent: Record<string, MediaIntegritySourceSnapshot> };
    },
    correlationId: string
  ): Promise<MediaDeleteResult> {
    const resourceRef = `${domain}:${identityId}`;
    if (opts.retention && (opts.removeEntry || !opts.stopMonitoring || !opts.expectedFileIds))
      return {
        status: "reconciliation_required",
        filesRecycled: 0,
        stillOnDisk: [],
        reason: "A retention retirement stops monitoring a reviewed file set; review it again",
        reasonMessage: successDescriptor("successMessage.commandRefusal.c3fe15fa7a"),
      };
    if (opts.removeEntry || opts.retention) {
      const blocker = await this.fileSetRemovalBlockerView(domain, identityId);
      if (blocker)
        return {
          status: "reconciliation_required",
          filesRecycled: 0,
          stillOnDisk: [],
          reason: blocker.message,
          reasonMessage: blocker.displayMessage,
        };
    }
    const { files: present, ownLinks } = await this.#fileSetOwnership(
      domain,
      identityId,
      this.deps.db
    );
    if (
      opts.expectedFileIds &&
      (opts.expectedFileIds.length !== present.length ||
        present.some((file) => !opts.expectedFileIds!.includes(file.id)))
    )
      return {
        status: "reconciliation_required",
        filesRecycled: 0,
        stillOnDisk: present.map((file) => file.path),
        reason: "The files changed; review the deletion again",
        reasonMessage: successDescriptor("successMessage.commandRefusal.1b900847ae"),
      };
    const files = !opts.removeEntry || opts.removeEntry.deleteFiles ? present : [];
    if (
      files.length &&
      (await this.#fileSetShared(
        files.map((file) => file.id),
        ownLinks,
        this.deps.db
      ))
    )
      return {
        status: "reconciliation_required",
        filesRecycled: 0,
        stillOnDisk: files.map((file) => file.path),
        reason: "A file is also linked to another library item; resolve it in the Workbench first",
        reasonMessage: successDescriptor("successMessage.retirement.sharedFile"),
      };
    await opts.authorize?.(this.deps.db);
    // TODO 286: keeping an audiobook edition monitored reopens it for acquisition, so the exact
    // bytes recycled are pinned into the journal and its representations are retired afterwards.
    const reopensAudiobook =
      domain === "audiobook-edition" && !opts.stopMonitoring && !opts.removeEntry;
    let expectedContent: Record<string, MediaIntegritySourceSnapshot> | undefined;
    if (opts.retention) {
      const pinned = opts.retention.expectedContent;
      if (
        files.length === 0 ||
        Object.keys(pinned).length !== files.length ||
        files.some((file) => !pinned[file.id])
      )
        return {
          status: "reconciliation_required",
          filesRecycled: 0,
          stillOnDisk: files.map((entry) => entry.path),
          reason: "The reviewed retention unit no longer matches its files; review it again",
        reasonMessage: successDescriptor("successMessage.commandRefusal.b9cbc78a38"),
        };
      expectedContent = pinned;
    } else if (reopensAudiobook && files.length) {
      expectedContent = {};
      for (const file of files) {
        const live = await lstatSourceIdentity(file.path).catch(() => null);
        const snapshot =
          live?.type === "file"
            ? await mediaIntegritySourceSnapshot(file.path).catch(() => null)
            : null;
        if (!snapshot)
          return {
            status: "reconciliation_required",
            filesRecycled: 0,
            stillOnDisk: files.map((entry) => entry.path),
            reason: "A file is missing or not a regular file; rescan the library and review again",
        reasonMessage: successDescriptor("successMessage.commandRefusal.20b95d17e7"),
          };
        expectedContent[file.id] = snapshot;
      }
    }
    let result: MediaDeleteResult = {
      status: "removed",
      filesRecycled: 0,
      stillOnDisk: [],
      reason: null,
    };
    if (files.length) {
      result = await this.#executeDeletion({
        ...(expectedContent ? { expectedContent } : {}),
        ...(opts.retention ? { requireExclusive: true } : {}),
        resourceRef,
        op: `${domain}.delete.files`,
        files,
        reason: opts.removeEntry
          ? `${domain} removed: ${opts.title}`
          : opts.retention
            ? `${domain} managed retention: ${opts.title}`
            : opts.stopMonitoring
              ? `files removed and ${domain} unmonitored: ${opts.title}`
              : `files removed; ${domain} kept monitored: ${opts.title}`,
        correlationId,
      });
      if (result.status !== "removed") return result;
    }
    const recycled = files.length
      ? (
          await this.deps.db
            .selectFrom("file_assets")
            .select("id")
            .where(
              "id",
              "in",
              files.map((file) => file.id)
            )
            .where("missing_since", "is not", null)
            .execute()
        ).map((row) => row.id)
      : [];
    if (
      opts.retention &&
      (recycled.length !== files.length ||
        result.filesRecycled !== files.length ||
        (result.sharedPreserved?.length ?? 0) > 0)
    ) {
      // a retention unit retires atomically or not at all: a preserved (shared) byte leaves every
      // mapping and the monitoring state untouched for review, like the Movie retention job
      const reason =
        "Not every file of the retention unit was exclusively recycled, so Mediarr kept its mappings and monitoring unchanged for review.";
      if (result.planId) await this.deps.deletion.markNeedsReview(result.planId, reason);
      return {
        ...result,
        status: "reconciliation_required",
        filesRecycled: recycled.length,
        stillOnDisk: result.sharedPreserved ?? [],
        reason,
        reasonMessage: successDescriptor("successMessage.commandRefusal.e75ed84975"),
      };
    }
    let tombstoneId: string | undefined;
    try {
      tombstoneId = await this.deps.db.transaction().execute(async (trx) => {
        await opts.authorize?.(trx);
        if (opts.retention) {
          // an import or acquisition admitted while the journal ran must not be stranded
          await this.#lockFileSetParents(domain, identityId, trx);
          const late = await this.fileSetRemovalBlockerView(domain, identityId, trx);
          if (late) throw presentedDeletionConflict(late);
        }
        if (recycled.length) {
          // only this entry's own link rows are detached
          if (domain === "album") {
            await trx
              .deleteFrom("track_file_mappings")
              .where("file_asset_id", "in", recycled)
              .where("track_id", "in", (eb) =>
                eb
                  .selectFrom("tracks as t")
                  .innerJoin("album_editions as e", "e.id", "t.album_edition_id")
                  .select("t.id")
                  .where("e.album_group_identity_id", "=", identityId)
              )
              .execute();
            await trx
              .deleteFrom("music_representation_files")
              .where("file_asset_id", "in", recycled)
              .where("edition_id", "in", (eb) =>
                eb
                  .selectFrom("album_editions")
                  .select("id")
                  .where("album_group_identity_id", "=", identityId)
              )
              .execute();
            await trx
              .deleteFrom("music_file_assignments")
              .where("file_asset_id", "in", recycled)
              .where("album_identity_id", "=", identityId)
              .execute();
          } else if (domain === "book") {
            await trx
              .deleteFrom("edition_format_assets")
              .where("file_asset_id", "in", recycled)
              .where("edition_id", "in", (eb) =>
                eb
                  .selectFrom("book_editions")
                  .select("id")
                  .where("work_identity_id", "=", identityId)
              )
              .execute();
          } else if (domain === "audiobook-edition") {
            await trx
              .updateTable("audiobook_parts")
              .set({ file_asset_id: null, status: "missing" })
              .where("file_asset_id", "in", recycled)
              .where("representation_id", "in", (eb) =>
                eb
                  .selectFrom("audiobook_representations")
                  .select("id")
                  .where("edition_identity_id", "=", identityId)
              )
              .execute();
            // only a complete recycle reopens the edition; history rows are kept as provenance
            if (reopensAudiobook && recycled.length === files.length) {
              // parts whose file a scan already found missing are detached too, otherwise the
              // reopened edition would stay blocked on a link to bytes that no longer exist
              await trx
                .updateTable("audiobook_parts")
                .set({ file_asset_id: null, status: "missing" })
                .where("representation_id", "in", (eb) =>
                  eb
                    .selectFrom("audiobook_representations")
                    .select("id")
                    .where("edition_identity_id", "=", identityId)
                )
                .where("file_asset_id", "in", (eb) =>
                  eb.selectFrom("file_assets").select("id").where("missing_since", "is not", null)
                )
                .execute();
              await trx
                .updateTable("audiobook_representations")
                .set({ status: "retired", is_default: 0, updated_at: nowIso() })
                .where("edition_identity_id", "=", identityId)
                .execute();
            }
          } else {
            await trx
              .updateTable("game_editions")
              .set({ file_asset_id: null })
              .where("file_asset_id", "in", recycled)
              .where("game_identity_id", "=", identityId)
              .execute();
          }
          // a consumer that appeared while the journal ran makes the deletion review work
          if (await this.#fileSetShared(recycled, new Map(), trx))
            throw presentedDeletionConflict(successMessage("successMessage.commandRefusal.f7fe3fb7db"));
        }
        if (!opts.stopMonitoring && !opts.removeEntry) return undefined;
        if (domain === "album")
          await trx
            .updateTable("album_groups")
            .set({ monitored: 0 })
            .where("identity_id", "=", identityId)
            .execute();
        else if (domain === "book")
          await trx
            .updateTable("works")
            .set({ monitored: 0 })
            .where("identity_id", "=", identityId)
            .execute();
        else if (domain === "audiobook-edition")
          await trx
            .updateTable("audiobook_editions")
            .set({ monitored: 0 })
            .where("identity_id", "=", identityId)
            .execute();
        else
          await trx
            .updateTable("games")
            .set({ monitored: 0 })
            .where("identity_id", "=", identityId)
            .execute();
        const recorded = await new TombstoneService(trx).record({
          resourceRef,
          identityId,
          title: opts.title,
          reason: opts.retention ? "retention_pruned" : "operator_deleted",
          detail: opts.removeEntry
            ? "Removed from the library by an administrator"
            : opts.retention
              ? "Retired by managed retention after operator review"
              : "Files removed and monitoring stopped by an administrator",
          createdBy: opts.createdBy ?? null,
        });
        if (opts.removeEntry) {
          // take the parent-row locks the import admissions take, so an admission racing this
          // removal either commits first (and is seen below) or waits until the entry is gone
          await this.#lockFileSetParents(domain, identityId, trx);
          // re-checked inside the transaction: nothing started using the entry since review
          const late = await this.fileSetRemovalBlockerView(domain, identityId, trx);
          if (late) throw presentedDeletionConflict(late);
          if (domain === "game") {
            await trx
              .deleteFrom("game_editions")
              .where("game_identity_id", "=", identityId)
              .execute();
            await trx.deleteFrom("games").where("identity_id", "=", identityId).execute();
          } else if (domain === "album") {
            const editions = trx
              .selectFrom("album_editions")
              .select("id")
              .where("album_group_identity_id", "=", identityId);
            const representations = trx
              .selectFrom("music_representations")
              .select("id")
              .where("edition_id", "in", editions);
            // what the file detach left (missing files, prepared empty slots) goes with the album
            await trx
              .deleteFrom("music_rendition_desired_assignments")
              .where("representation_id", "in", representations)
              .execute();
            await trx
              .deleteFrom("music_representation_files")
              .where("edition_id", "in", editions)
              .execute();
            await trx
              .deleteFrom("music_file_assignments")
              .where("album_identity_id", "=", identityId)
              .execute();
            await trx
              .deleteFrom("music_representations")
              .where("edition_id", "in", editions)
              .execute();
            // editions, tracks and track mappings cascade from the album group
            await trx.deleteFrom("album_groups").where("identity_id", "=", identityId).execute();
          } else if (domain === "book") {
            // editions, format targets and format assets cascade from the Work
            await trx.deleteFrom("works").where("identity_id", "=", identityId).execute();
          } else if (domain === "audiobook-edition") {
            // the desired rendition belongs to the edition being removed (restrict FK)
            await trx
              .deleteFrom("audiobook_desired_assignments")
              .where("edition_identity_id", "=", identityId)
              .execute();
            await trx
              .deleteFrom("audiobook_editions")
              .where("identity_id", "=", identityId)
              .execute();
          }
        }
        return recorded;
      });
    } catch (error) {
      if (!(error instanceof DeletionTargetConflict)) {
        // the files may already be recycled: leave the plan as review work, never half-finalized
        if (result.planId)
          await this.deps.deletion.markNeedsReview(
            result.planId,
            "Recording the deletion failed after the files were recycled; review the entry"
          );
        throw error;
      }
      if (result.planId) await this.deps.deletion.markNeedsReview(result.planId, error.message);
      return { ...result, status: "reconciliation_required", reason: error.message, reasonMessage: (error as PresentedDeletionConflict).reasonMessage };
    }
    // Preserved shared files stay linked to this entry, so their library claim must stay active.
    const keptShared = files.map((file) => file.id).filter((id) => !recycled.includes(id));
    if (result.planId)
      await this.deps.deletion.finalize(result.planId, { keepClaimsFor: keptShared });
    await this.deps.events.append(
      opts.removeEntry ? `${domain}.removed` : `${domain}.files.deleted`,
      {
        correlationId,
        resourceRef,
        payload: {
          planId: result.planId ?? null,
          filesRecycled: recycled.length,
          stopMonitoring: opts.stopMonitoring,
          removedEntry: Boolean(opts.removeEntry),
        },
      }
    );
    return { ...result, ...(tombstoneId ? { tombstoneId } : {}) };
  }

  async previewAttachmentFile(domain: AttachmentDomain, identityId: string, db: Db = this.deps.db) {
    const table = ATTACHMENT_TABLE[domain];
    const row = await db
      .selectFrom(`${table} as owner` as "creator_media as owner")
      .innerJoin("file_assets as f", "f.id", "owner.file_asset_id")
      .select(["f.id", "f.path", "f.size_bytes"])
      .where("owner.identity_id", "=", identityId)
      .where("f.missing_since", "is", null)
      .executeTakeFirst();
    return row
      ? {
          file: { id: row.id, path: row.path },
          fileIds: [row.id],
          count: 1,
          totalBytes: Number(row.size_bytes ?? 0),
        }
      : { file: null, fileIds: [] as string[], count: 0, totalBytes: 0 };
  }

  /**
   * Recycle the one attached file of a creator media item or comic issue through the deletion
   * journal (master TODO 135/136). keepMonitoring: the entry stays monitored and is wanted again,
   * with no tombstone. stopMonitoring: the entry is unmonitored and a tombstone fences automatic
   * re-acquisition. A shared or concurrently re-bound file refuses instead of guessing.
   */
  async recycleAttachmentFile(
    domain: AttachmentDomain,
    identityId: string,
    opts: {
      stopMonitoring: boolean;
      title: string;
      authorize?: (db: Db) => Promise<void>;
      expectedFileIds?: readonly string[];
      expectedFilePaths?: readonly string[];
      /** Recheck job/policy evidence at the existing fenced physical recycle boundary. */
      assertActive?: (db: Db) => Promise<void>;
      createdBy?: string | null;
      /** an automatic keep-newest prune, recorded as such rather than as an operator delete */
      retention?: boolean;
    },
    correlationId: string
  ): Promise<MediaDeleteResult> {
    const resourceRef = `${domain}:${identityId}`;
    const { file } = await this.previewAttachmentFile(domain, identityId);
    if (
      !file ||
      (opts.expectedFileIds &&
        (opts.expectedFileIds.length !== 1 || opts.expectedFileIds[0] !== file.id)) ||
      (opts.expectedFilePaths &&
        (opts.expectedFilePaths.length !== 1 || opts.expectedFilePaths[0] !== file.path))
    )
      return {
        status: "reconciliation_required",
        filesRecycled: 0,
        stillOnDisk: file ? [file.path] : [],
        reason: "The attached file changed; review the deletion again",
        reasonMessage: successDescriptor("successMessage.commandRefusal.2e7baf8314"),
      };
    await opts.authorize?.(this.deps.db);
    const targetWitness: DeletionTargetWitness = {
      kind: "attachment",
      domain,
      identityId,
      fileAssetId: file.id,
    };
    const result = await this.#executeDeletion({
      targetWitness,
      resourceRef,
      op: `${domain}.delete.files`,
      ...(opts.assertActive ? { assertActive: opts.assertActive } : {}),
      files: [file],
      reason: opts.retention
        ? `${domain} retention: ${opts.title}`
        : opts.stopMonitoring
          ? `file removed and ${domain} unmonitored: ${opts.title}`
          : `file removed; ${domain} kept monitored: ${opts.title}`,
      correlationId,
    });
    if (result.status !== "removed") return result;
    const preserved = result.sharedPreserved?.includes(file.path) ?? false;
    const table = ATTACHMENT_TABLE[domain];
    const now = nowIso();
    let tombstoneId: string | undefined;
    try {
      tombstoneId = await this.deps.db.transaction().execute(async (trx) => {
        await opts.authorize?.(trx);
        if (!preserved && (await hasOtherDeletionTargetReferences(trx, targetWitness)))
          throw presentedDeletionConflict(successMessage("successMessage.commandRefusal.fc9b4373a3"));
        const detached = await trx
          .updateTable(table as "creator_media")
          .set({
            file_asset_id: null,
            ...(opts.stopMonitoring ? { monitored: 0, wanted: 0 } : { wanted: 1 }),
            updated_at: now,
          })
          .where("identity_id", "=", identityId)
          .where("file_asset_id", "=", file.id)
          .executeTakeFirst();
        if (detached.numUpdatedRows !== 1n)
          throw presentedDeletionConflict(successMessage("successMessage.commandRefusal.4e7766e039"));
        if (!preserved)
          await trx
            .updateTable("file_assets")
            .set({ missing_since: now, updated_at: now })
            .where("id", "=", file.id)
            .execute();
        if (!opts.stopMonitoring) return undefined;
        return new TombstoneService(trx).record({
          resourceRef,
          identityId,
          title: opts.title,
          reason: opts.retention ? "retention_pruned" : "manually_deleted",
          detail: opts.retention
            ? "Removed by the keep-newest retention policy"
            : "File removed and monitoring stopped by an administrator",
          createdBy: opts.createdBy ?? null,
        });
      });
    } catch (error) {
      if (!(error instanceof DeletionTargetConflict)) throw error;
      if (result.planId) await this.deps.deletion.markNeedsReview(result.planId, error.message);
      return {
        ...result,
        status: "reconciliation_required",
        reason: error.message,
        stillOnDisk: result.sharedPreserved ?? [],
      };
    }
    if (result.planId) await this.deps.deletion.finalize(result.planId);
    // Creator media has no wanted sweep: "keep monitoring" queues the fresh copy itself (comic issues
    // are picked up by the hunt). The guard still decides; Paused/Drain simply leave it wanted.
    if (!opts.stopMonitoring && domain === "creator-media") {
      const decision = await this.deps.guard.authorize("creator-media.reacquire", "acquire");
      if (decision.allowed)
        await this.deps.engine.enqueue(
          "creator.acquire",
          { mediaId: identityId },
          { idempotencyKey: `creator:${identityId}`, correlationId }
        );
    }
    await this.deps.events.append(`${domain}.file.deleted`, {
      correlationId,
      resourceRef,
      payload: {
        planId: result.planId ?? null,
        tombstoneId: tombstoneId ?? null,
        stopMonitoring: opts.stopMonitoring,
        sharedPreserved: (result.sharedPreserved ?? []).length,
      },
    });
    return { ...result, ...(tombstoneId ? { tombstoneId } : {}) };
  }

  /**
   * Start one explicit, administrator-reviewed representation retirement. This is deliberately not
   * a bulk scheduler: the browser chooses one forecast candidate, this command rebuilds it from
   * current Media Truth, and only then creates a durable deletion plan + job.
   */
  async #assertWatchedReplacement(
    input: Pick<RepresentationRetentionJobInput, "target" | "createdBy" | "watchedDownsize">,
    db: Db,
    jobId?: string
  ): Promise<void> {
    const proof = input.watchedDownsize;
    if (!proof || !input.createdBy || !this.deps.retentionRoots) throw new AppError(ErrorCode.CONFLICT, "Current replacement retirement proof is unavailable", 409);
    watchedDownsizeProofDigest(proof);
    if (proof.profileId !== input.target.profileId || proof.sourceRepresentationId !== input.target.representationId || proof.sourceFileAssetId !== input.target.fileAssetId || proof.resourceRef !== input.target.resourceRef)
      throw new AppError(ErrorCode.CONFLICT, "Replacement proof belongs to a different retirement target", 409);
    const authority = async () => {
      const actor = await db.selectFrom("users").select(["id", "username", "role", "disabled_at"]).where("id", "=", input.createdBy!).executeTakeFirst();
      if (!actor || actor.role !== "admin" || actor.disabled_at !== null) throw new AppError(ErrorCode.FORBIDDEN, "Current replacement retirement permission changed", 403);
      if (jobId) {
        const job = await db.selectFrom("jobs").select(["actor_user_id", "resource_ref", "type"]).where("id", "=", jobId).executeTakeFirst();
        if (!job || job.actor_user_id !== actor.id || job.resource_ref !== proof.resourceRef || job.type !== "representation.retention.prune") throw new AppError(ErrorCode.CONFLICT, "Replacement retirement execution binding changed", 409);
      }
      const decision = await this.deps.guardForDatabase(db).authorize("representation.retention.prune", "destructive");
      if (!decision.allowed || decision.planOnly) throw new AppError(ErrorCode.EFFECT_DENIED, "Current runtime mode holds replacement retirement", 503);
      return freshPrivacyScope({ sessionUser: { id: actor.id, username: actor.username, role: "admin" } }, db);
    };
    const before = await authority();
    await assertWatchedDownsizeCurrent(db, this.deps.retentionRoots(), proof, { adult: before.adult });
    if ((await authority()).adult !== before.adult) throw new AppError(ErrorCode.FORBIDDEN, "Current replacement retirement privacy changed", 403);
  }

  async requestRepresentationRetention(
    input: { profileId: string; fileAssetId: string; createdBy: string | null; watchedDownsize?: WatchedDownsizeProof; authorize?: (trx: Db) => Promise<void> },
    correlationId: string
  ): Promise<RepresentationRetentionRequestResult> {
    const target = await resolveRepresentationRetentionCandidate(
      this.deps.db,
      input.profileId,
      input.fileAssetId
    );
    if (!target) {
      return {
        status: "review_required",
        reason:
          "This file is no longer the only present, managed, age-eligible representation for its slot. Refresh the review before trying again.",
        reasonMessage: successDescriptor("successMessage.commandRefusal.93ac97c52a"),
      };
    }

    if (input.watchedDownsize) {
      if (!input.authorize) throw new AppError(ErrorCode.FORBIDDEN, "Current replacement retirement authority is required", 403);
      await this.deps.db.transaction().execute(async trx => {
        await input.authorize!(trx);
        await this.#assertWatchedReplacement({ target, createdBy: input.createdBy, watchedDownsize: input.watchedDownsize! }, trx);
      });
    }
    const idempotencyKey = `representation-retention:${target.representationId}:${target.fileAssetId}`;
    const active = await this.deps.db
      .selectFrom("jobs")
      .select(["id", "payload"])
      .where("type", "=", "representation.retention.prune")
      .where("idempotency_key", "=", idempotencyKey)
      .where("status", "in", ["queued", "running"])
      .executeTakeFirst();
    if (active) {
      let planId: string | undefined;
      try {
        const payload = JSON.parse(active.payload) as Partial<RepresentationRetentionJobInput>;
        if (input.watchedDownsize && (!payload.watchedDownsize || payload.createdBy !== input.createdBy || watchedDownsizeProofDigest(payload.watchedDownsize) !== watchedDownsizeProofDigest(input.watchedDownsize)))
          return { status: "review_required", reason: "A different retirement review is already in progress. Inspect it before submitting this replacement." };
        if (typeof payload.planId === "string") planId = payload.planId;
      } catch {
        if (input.watchedDownsize) return { status: "review_required", reason: "The active retirement has no usable replacement proof. Inspect it before continuing." };
        // The active job remains authoritative even if a damaged payload cannot surface its plan id.
      }
      return {
        status: "queued",
        reason: "A reviewed retirement is already in progress.",
        reasonMessage: successDescriptor("successMessage.commandRefusal.160a9f242b"),
        jobId: active.id,
        ...(planId ? { planId } : {}),
      };
    }

    // Planning happens before authorization so Safe Mode and Observe retain an exact, durable preview
    // without touching the filesystem.
    const plan = await this.deps.deletion.createPlan({
      resourceRef: target.resourceRef,
      files: [{ id: target.fileAssetId, path: target.path }],
      correlationId,
    });
    const planned = plan.files[0];
    if (plan.files.length !== 1 || !planned || planned.action !== "recycle") {
      const shared = plan.files
        .filter((file) => file.action === "preserve_shared")
        .map((file) => file.path);
      const reason =
        shared.length > 0
          ? "The selected bytes still have another owner. Mediarr kept every mapping and file unchanged for review."
          : "The file path or its ownership evidence is ambiguous, so Mediarr did not schedule a recycle.";
      await this.deps.deletion.markNeedsReview(plan.id, reason);
      await this.deps.events.append("representation.retention.review_required", {
        correlationId,
        resourceRef: target.resourceRef,
        payload: {
          profileId: target.profileId,
          fileAssetId: target.fileAssetId,
          slot: target.slotKey,
          planId: plan.id,
          reason,
          sharedPreserved: shared,
        },
      });
      return {
        status: "review_required",
        reason,
        reasonMessage: (shared.length > 0 ? successDescriptor("successMessage.commandRefusal.01bab7caa4") : successDescriptor("successMessage.commandRefusal.6772675a0f")),
        planId: plan.id,
        ...(shared.length > 0 ? { sharedPreserved: shared } : {}),
      };
    }

    const decision = await this.deps.guard.authorize(
      "representation.retention.prune",
      "destructive"
    );
    if (decision.planOnly || !decision.allowed) {
      await this.deps.events.append("mutation.suppressed", {
        correlationId,
        resourceRef: target.resourceRef,
        payload: {
          op: "representation.retention.prune",
          mode: decision.mode,
          reason: decision.reason,
          planId: plan.id,
          slot: target.slotKey,
        },
      });
      return { status: "plan_only", reason: decision.reason, ...(decision.reasonMessage ? { reasonMessage: decision.reasonMessage } : {}), planId: plan.id };
    }

    const payload = {
      planId: plan.id, target, createdBy: input.createdBy,
      ...(input.watchedDownsize ? { watchedDownsize: input.watchedDownsize } : {}),
    } satisfies RepresentationRetentionJobInput;
    const options = { idempotencyKey, resourceRef: target.resourceRef, correlationId, workload: "archival" as const, maxAttempts: 3, timeoutMs: 120_000,
      ...(input.watchedDownsize && input.createdBy ? { actorUserId: input.createdBy } : {}) };
    const jobId = input.watchedDownsize ? await this.deps.db.transaction().execute(async trx => {
      await input.authorize!(trx);
      await this.#assertWatchedReplacement(payload, trx);
      const queued = await this.deps.engine.enqueueInTransaction(trx, "representation.retention.prune", payload, options);
      const saved = await trx.selectFrom("jobs").select(["payload", "actor_user_id"]).where("id", "=", queued.id).executeTakeFirstOrThrow();
      let same = false;
      try {
        const existing = JSON.parse(saved.payload) as Partial<RepresentationRetentionJobInput>;
        same = saved.actor_user_id === input.createdBy && !!existing.watchedDownsize && watchedDownsizeProofDigest(existing.watchedDownsize) === watchedDownsizeProofDigest(input.watchedDownsize);
      } catch { /* A concurrently reused legacy/damaged job never acquires replacement authority. */ }
      if (!same) throw new AppError(ErrorCode.CONFLICT, "A different retirement was admitted concurrently. Inspect its current review.", 409);
      await input.authorize!(trx);
      return queued.id;
    }) : await this.deps.engine.enqueue(
      "representation.retention.prune",
      payload,
      options
    );
    await this.deps.events.append("representation.retention.queued", {
      correlationId,
      resourceRef: target.resourceRef,
      jobId,
      payload: {
        profileId: target.profileId,
        fileAssetId: target.fileAssetId,
        slot: target.slotKey,
        planId: plan.id,
      },
    });
    return { status: "queued", reason: null, planId: plan.id, jobId };
  }

  /** Execute a previously reviewed retention plan; called only by the durable job handler. */
  async executeRepresentationRetention(
    input: RepresentationRetentionJobInput,
    context: JobContext
  ): Promise<RepresentationRetentionJobResult> {
    const plan = await this.deps.deletion.getPlan(input.planId);
    const planned = plan?.files[0];
    if (
      !plan ||
      plan.resourceRef !== input.target.resourceRef ||
      plan.files.length !== 1 ||
      !planned ||
      planned.action !== "recycle" ||
      planned.fileAssetId !== input.target.fileAssetId ||
      planned.path !== input.target.path
    ) {
      return this.#reviewRetentionJob(
        input,
        context.correlationId,
        successMessage("successMessage.commandRefusal.f25491cae5")
      );
    }

    // A worker may have crashed after the recycle journal completed but before Media Truth could be
    // retired. Finish that exact journal rather than re-planning a now-missing source path.
    const alreadyRecycled = await this.#retentionPlanRecycled(input);
    if (alreadyRecycled) {
      if (await this.#retentionAlreadyApplied(input.target)) {
        const tombstoneId = await this.#recordRetentionTombstone(input.target, input.createdBy);
        await this.deps.deletion.finalize(input.planId);
        return {
          status: "retired",
          reason: null,
          planId: input.planId,
          tombstoneId,
          replayed: true,
        };
      }
      return this.#completeRetentionOrReview(input, context.correlationId, true);
    }

    await context.setPhase("revalidating reviewed retention target");
    const current = await resolveRepresentationRetentionCandidate(
      this.deps.db,
      input.target.profileId,
      input.target.fileAssetId
    );
    if (!current || !sameRetentionTarget(input.target, current)) {
      return this.#reviewRetentionJob(
        input,
        context.correlationId,
        successMessage("successMessage.commandRefusal.6ba5a24620")
      );
    }

    // This is the cancellation fence. Before starting the filesystem journal a cancelled, expired,
    // or superseded worker must not touch the source file.
    await context.assertActive?.();
    if (input.watchedDownsize) {
      try { await this.#assertWatchedReplacement(input, this.deps.db, context.jobId); }
      catch (error) { return this.#reviewRetentionJob(input, context.correlationId, error instanceof Error ? error.message : "The replacement needs review before retiring the source"); }
    }
    await context.setPhase("recycling reviewed representation");
    const execution = await this.deps.deletion.execute(
      input.planId,
      `managed representation retention: ${input.target.itemLabel} (${input.target.slotKey})`,
      input.watchedDownsize ? { assertActive: async () => {
        if (!context.assertActive) throw new Error("Replacement retirement requires current execution ownership");
        await context.assertActive(); context.signal.throwIfAborted();
        await this.#assertWatchedReplacement(input, this.deps.db, context.jobId);
        await context.assertActive(); context.signal.throwIfAborted();
      } } : {}
    );
    if (execution.status !== "completed") {
      return this.#reviewRetentionJob(
        input,
        context.correlationId,
        execution.reason ??
          "The deletion journal needs review before the representation can be retired."
      );
    }
    if (
      execution.preservedSharedFiles.length > 0 ||
      execution.recycledFiles.length !== 1 ||
      execution.recycledFiles[0] !== input.target.path
    ) {
      return this.#reviewRetentionJob(
        input,
        context.correlationId,
        successMessage("successMessage.commandRefusal.bb43315c6b")
      );
    }
    // The source is now durably recycled. Do NOT place another cancellation fence here: a late
    // cancel must not strand a missing file behind an active representation mapping. The following
    // finalization is the same recovery-safe commit performed after a process restart.
    await context.setPhase("finalizing reviewed representation");
    return this.#completeRetentionOrReview(input, context.correlationId, false);
  }

  async #completeRetentionOrReview(
    input: RepresentationRetentionJobInput,
    correlationId: string,
    replayed: boolean
  ): Promise<RepresentationRetentionJobResult> {
    try {
      return await this.#completeRetention(input, correlationId, replayed);
    } catch (error) {
      if (!(error instanceof RetentionFinalizationConflict)) throw error;
      return this.#reviewRetentionJob(
        input,
        correlationId,
        successMessage("successMessage.commandRefusal.6e0f65c9b7")
      );
    }
  }

  async #reviewRetentionJob(
    input: RepresentationRetentionJobInput,
    correlationId: string,
    value: string | LocalizedApplicationMessage
  ): Promise<RepresentationRetentionJobResult> {
    const reason = typeof value === "string" ? value : value.message;
    await this.deps.deletion.markNeedsReview(input.planId, reason);
    await this.deps.events.append("representation.retention.review_required", {
      correlationId,
      resourceRef: input.target.resourceRef,
      payload: {
        profileId: input.target.profileId,
        fileAssetId: input.target.fileAssetId,
        slot: input.target.slotKey,
        planId: input.planId,
        reason,
      },
    });
    return { status: "review_required", reason, planId: input.planId, ...(typeof value !== "string" && value.displayMessage ? { reasonMessage: value.displayMessage } : {}) };
  }

  async #retentionPlanRecycled(input: RepresentationRetentionJobInput): Promise<boolean> {
    const [asset, operations] = await Promise.all([
      this.deps.db
        .selectFrom("file_assets")
        .select("missing_since")
        .where("id", "=", input.target.fileAssetId)
        .executeTakeFirst(),
      this.deps.db
        .selectFrom("file_operations")
        .select(["state", "expected"])
        .where("plan_id", "=", input.planId)
        .execute(),
    ]);
    if (!asset?.missing_since) return false;
    return operations.some((operation) => {
      if (operation.state !== "done") return false;
      try {
        return (
          (JSON.parse(operation.expected) as { fileAssetId?: unknown }).fileAssetId ===
          input.target.fileAssetId
        );
      } catch {
        return false;
      }
    });
  }

  async #retentionAlreadyApplied(
    target: ResolvedRepresentationRetentionCandidate
  ): Promise<boolean> {
    const asset = await this.deps.db
      .selectFrom("file_assets")
      .select("missing_since")
      .where("id", "=", target.fileAssetId)
      .executeTakeFirst();
    if (!asset?.missing_since) return false;
    if (target.kind === "movie") {
      const [representation, mapping] = await Promise.all([
        this.deps.db
          .selectFrom("movie_representations")
          .select("monitored")
          .where("id", "=", target.representationId)
          .executeTakeFirst(),
        this.deps.db
          .selectFrom("movie_representation_files")
          .select("file_asset_id")
          .where("representation_id", "=", target.representationId)
          .where("file_asset_id", "=", target.fileAssetId)
          .executeTakeFirst(),
      ]);
      return representation?.monitored === 0 && !mapping;
    }
    const [representation, mapping] = await Promise.all([
      this.deps.db
        .selectFrom("episode_representations")
        .select("monitored")
        .where("id", "=", target.representationId)
        .executeTakeFirst(),
      this.deps.db
        .selectFrom("episode_representation_files")
        .select("file_asset_id")
        .where("representation_id", "=", target.representationId)
        .where("file_asset_id", "=", target.fileAssetId)
        .executeTakeFirst(),
    ]);
    return representation?.monitored === 0 && !mapping;
  }

  async #completeRetention(
    input: RepresentationRetentionJobInput,
    correlationId: string,
    replayed: boolean
  ): Promise<RepresentationRetentionJobResult> {
    const target = input.target;
    const now = nowIso();
    await this.deps.db.transaction().execute(async (trx) => {
      const asset = await trx
        .selectFrom("file_assets")
        .select("missing_since")
        .where("id", "=", target.fileAssetId)
        .executeTakeFirst();
      if (!asset?.missing_since) throw new RetentionFinalizationConflict();

      const removed =
        target.kind === "movie"
          ? await trx
              .deleteFrom("movie_representation_files")
              .where("representation_id", "=", target.representationId)
              .where("file_asset_id", "=", target.fileAssetId)
              .executeTakeFirst()
          : await trx
              .deleteFrom("episode_representation_files")
              .where("representation_id", "=", target.representationId)
              .where("file_asset_id", "=", target.fileAssetId)
              .executeTakeFirst();
      if (Number(removed.numDeletedRows ?? 0) !== 1) {
        throw new RetentionFinalizationConflict();
      }

      const retired =
        target.kind === "movie"
          ? await trx
              .updateTable("movie_representations")
              .set({ monitored: 0, status: "wanted", updated_at: now })
              .where("id", "=", target.representationId)
              .executeTakeFirst()
          : await trx
              .updateTable("episode_representations")
              .set({ monitored: 0, status: "wanted", updated_at: now })
              .where("id", "=", target.representationId)
              .executeTakeFirst();
      if (Number(retired.numUpdatedRows ?? 0) !== 1) {
        throw new RetentionFinalizationConflict();
      }
    });

    const tombstoneId = await this.#recordRetentionTombstone(target, input.createdBy);
    await this.deps.deletion.finalize(input.planId);
    await this.deps.events.append("representation.retention.retired", {
      correlationId,
      resourceRef: target.resourceRef,
      payload: {
        profileId: target.profileId,
        fileAssetId: target.fileAssetId,
        path: target.path,
        slot: target.slotKey,
        planId: input.planId,
        tombstoneId,
        replayed,
      },
    });
    return { status: "retired", reason: null, planId: input.planId, tombstoneId, replayed };
  }

  async #recordRetentionTombstone(
    target: ResolvedRepresentationRetentionCandidate,
    createdBy: string | null
  ): Promise<string> {
    return this.deps.tombstones.record({
      resourceRef: target.resourceRef,
      identityId: target.identityId,
      representationSlot: target.slotKey,
      title: target.title,
      year: target.year,
      reason: "retention_pruned",
      detail: `Managed retention retired the ${target.slotKey} representation after ${target.eligibleSince}.`,
      createdBy,
    });
  }

  /**
   * C3/H6 slot-scoped series delete: recycle only the files in ONE representation slot (across all
   * episodes), remove that slot's representation rows, and KEEP the series + other slots. Destructive
   * gate applies (Safe Mode / deny-all → plan-only, nothing recycled, rows kept).
   */
  async #deleteSeriesRepresentation(
    identityId: string,
    slotKey: string,
    deleteFiles: boolean,
    correlationId: string,
    tombstone: MediaDeletionTombstone
  ): Promise<MediaDeleteResult> {
    const resourceRef = `series:${identityId}`;
    const reps = await this.deps.db
      .selectFrom("episode_representations")
      .innerJoin("episodes", "episodes.identity_id", "episode_representations.episode_identity_id")
      .select(["episode_representations.id as repId"])
      .where("episodes.series_identity_id", "=", identityId)
      .where("episode_representations.slot_key", "=", slotKey)
      .execute();
    const repIds = reps.map((r) => r.repId);
    // the live files held by this slot
    const fileRows = repIds.length
      ? await this.deps.db
          .selectFrom("episode_representation_files")
          .innerJoin("file_assets", "file_assets.id", "episode_representation_files.file_asset_id")
          .select(["file_assets.id as id", "file_assets.path as path"])
          .where("episode_representation_files.representation_id", "in", repIds)
          .where("file_assets.missing_since", "is", null)
          .execute()
      : [];

    let deletionResult: MediaDeleteResult | undefined;
    if (deleteFiles) {
      deletionResult = await this.#executeDeletion({
        resourceRef,
        op: "series.delete.representation",
        files: fileRows,
        reason: `removed via ${slotKey}-persona (representation delete)`,
        correlationId,
        context: { slot: slotKey },
      });
      if (deletionResult.status !== "removed") return deletionResult;
    }
    const tombstoneId = await this.#recordOperatorTombstone(tombstone);
    // drop this slot's representation rows (files cascade); the series + other slots are untouched
    if (repIds.length)
      await this.deps.db.deleteFrom("episode_representations").where("id", "in", repIds).execute();
    if (deletionResult?.planId) await this.deps.deletion.finalize(deletionResult.planId);
    await this.deps.events.append("series.representation.removed", {
      correlationId,
      resourceRef,
      payload: {
        slot: slotKey,
        deleteFiles,
        planId: deletionResult?.planId ?? null,
        tombstoneId,
        sharedPreserved: deletionResult?.sharedPreserved ?? [],
      },
    });
    return deletionResult
      ? { ...deletionResult, tombstoneId }
      : { status: "removed", filesRecycled: 0, stillOnDisk: [], reason: null, tombstoneId };
  }

  /** V3-C3 slot-scoped movie delete: recycle only ONE representation slot's files, drop that slot's
   * rows, and KEEP the movie + other slots (HD). Destructive gate applies (Safe Mode / deny-all → plan-only). */
  async #deleteMovieRepresentation(
    identityId: string,
    slotKey: string,
    deleteFiles: boolean,
    correlationId: string,
    tombstone: MediaDeletionTombstone
  ): Promise<MediaDeleteResult> {
    const resourceRef = `movie:${identityId}`;
    const reps = await this.deps.db
      .selectFrom("movie_representations")
      .innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id")
      .select(["movie_representations.id as repId"])
      .where("movie_editions.movie_identity_id", "=", identityId)
      .where("movie_representations.slot_key", "=", slotKey)
      .execute();
    const repIds = reps.map((r) => r.repId);
    const fileRows = repIds.length
      ? await this.deps.db
          .selectFrom("movie_representation_files")
          .innerJoin("file_assets", "file_assets.id", "movie_representation_files.file_asset_id")
          .select(["file_assets.id as id", "file_assets.path as path"])
          .where("movie_representation_files.representation_id", "in", repIds)
          .where("file_assets.missing_since", "is", null)
          .execute()
      : [];

    let deletionResult: MediaDeleteResult | undefined;
    if (deleteFiles) {
      deletionResult = await this.#executeDeletion({
        resourceRef,
        op: "movie.delete.representation",
        files: fileRows,
        reason: `removed via ${slotKey}-persona (representation delete)`,
        correlationId,
        context: { slot: slotKey },
      });
      if (deletionResult.status !== "removed") return deletionResult;
    }
    const tombstoneId = await this.#recordOperatorTombstone(tombstone);
    if (repIds.length)
      await this.deps.db.deleteFrom("movie_representations").where("id", "in", repIds).execute();
    if (deletionResult?.planId) await this.deps.deletion.finalize(deletionResult.planId);
    await this.deps.events.append("movie.representation.removed", {
      correlationId,
      resourceRef,
      payload: {
        slot: slotKey,
        deleteFiles,
        planId: deletionResult?.planId ?? null,
        tombstoneId,
        sharedPreserved: deletionResult?.sharedPreserved ?? [],
      },
    });
    return deletionResult
      ? { ...deletionResult, tombstoneId }
      : { status: "removed", filesRecycled: 0, stillOnDisk: [], reason: null, tombstoneId };
  }

  /**
   * Present files linked to a movie/series through either the edition/episode mapping or any
   * representation. Representation-only links are included so a whole delete never orphans them.
   */
  async #presentMediaFiles(
    kind: "movie" | "series",
    identityId: string,
    db: Db = this.deps.db
  ): Promise<{ id: string; path: string }[]> {
    // AU-B5: drive the lookup from the title's own files. A correlated EXISTS per file asset made
    // SQLite visit every file in the library (times the episodes of a large series) for one review.
    const linked =
      kind === "movie"
        ? db
            .selectFrom("movie_edition_files as mf")
            .innerJoin("movie_editions as me", "me.id", "mf.edition_id")
            .select("mf.file_asset_id")
            .where("me.movie_identity_id", "=", identityId)
            .union(
              db
                .selectFrom("movie_representation_files as rf")
                .innerJoin("movie_representations as r", "r.id", "rf.representation_id")
                .innerJoin("movie_editions as me", "me.id", "r.edition_id")
                .select("rf.file_asset_id")
                .where("me.movie_identity_id", "=", identityId)
            )
        : db
            .selectFrom("episode_file_mappings as em")
            .innerJoin("episodes as e", "e.identity_id", "em.episode_identity_id")
            .select("em.file_asset_id")
            .where("e.series_identity_id", "=", identityId)
            .union(
              db
                .selectFrom("episode_representation_files as rf")
                .innerJoin("episode_representations as r", "r.id", "rf.representation_id")
                .innerJoin("episodes as e", "e.identity_id", "r.episode_identity_id")
                .select("rf.file_asset_id")
                .where("e.series_identity_id", "=", identityId)
            );
    const rows = await db
      .selectFrom("file_assets as f")
      .select(["f.id", "f.path"])
      .where("f.missing_since", "is", null)
      .where("f.id", "in", linked)
      .orderBy("f.id")
      .execute();
    return rows.map((row) => ({ id: row.id, path: row.path }));
  }

  /**
   * Refuses before any planning when the current file set differs from the reviewed one, or when a
   * file is also linked to another library item: recycling it would silently break that item.
   */
  async #refuseUnreviewedOrShared(
    kind: "movie" | "series",
    identityId: string,
    files: { id: string; path: string }[],
    opts: { expectedFileIds?: readonly string[] | undefined }
  ): Promise<MediaDeleteResult | null> {
    const refuse = (value: string | LocalizedApplicationMessage): MediaDeleteResult => ({
      status: "reconciliation_required",
      filesRecycled: 0,
      stillOnDisk: files.map((file) => file.path),
      reason: typeof value === "string" ? value : value.message,
      ...(typeof value !== "string" && value.displayMessage ? { reasonMessage: value.displayMessage } : {}),
    });
    if (opts.expectedFileIds) {
      const expected = [...opts.expectedFileIds].sort().join(",");
      if (
        files
          .map((file) => file.id)
          .sort()
          .join(",") !== expected
      )
        return refuse(successMessage("successMessage.commandRefusal.e48445f7d5"));
    }
    if (!files.length) return null;
    const ids = files.map((file) => file.id);
    const db = this.deps.db;
    const elsewhere = new Set<string>();
    const collect = (rows: { id: string }[]) => rows.forEach((row) => elsewhere.add(row.id));
    collect(
      await db
        .selectFrom("movie_edition_files as mf")
        .innerJoin("movie_editions as e", "e.id", "mf.edition_id")
        .select("mf.file_asset_id as id")
        .where("mf.file_asset_id", "in", ids)
        .$if(kind === "movie", (q) => q.where("e.movie_identity_id", "!=", identityId))
        .execute()
    );
    collect(
      await db
        .selectFrom("movie_representation_files as rf")
        .innerJoin("movie_representations as r", "r.id", "rf.representation_id")
        .innerJoin("movie_editions as e", "e.id", "r.edition_id")
        .select("rf.file_asset_id as id")
        .where("rf.file_asset_id", "in", ids)
        .$if(kind === "movie", (q) => q.where("e.movie_identity_id", "!=", identityId))
        .execute()
    );
    collect(
      await db
        .selectFrom("episode_file_mappings as em")
        .innerJoin("episodes as ep", "ep.identity_id", "em.episode_identity_id")
        .select("em.file_asset_id as id")
        .where("em.file_asset_id", "in", ids)
        .$if(kind === "series", (q) => q.where("ep.series_identity_id", "!=", identityId))
        .execute()
    );
    collect(
      await db
        .selectFrom("episode_representation_files as rf")
        .innerJoin("episode_representations as r", "r.id", "rf.representation_id")
        .innerJoin("episodes as ep", "ep.identity_id", "r.episode_identity_id")
        .select("rf.file_asset_id as id")
        .where("rf.file_asset_id", "in", ids)
        .$if(kind === "series", (q) => q.where("ep.series_identity_id", "!=", identityId))
        .execute()
    );
    for (const table of [
      "track_file_mappings",
      "music_representation_files",
      "edition_format_assets",
    ] as const)
      collect(
        await db
          .selectFrom(table)
          .select("file_asset_id as id")
          .where("file_asset_id", "in", ids)
          .execute()
      );
    collect(
      (
        await db
          .selectFrom("audiobook_parts")
          .select("file_asset_id as id")
          .where("file_asset_id", "in", ids)
          .execute()
      ).flatMap((row) => (row.id ? [{ id: row.id }] : []))
    );
    return elsewhere.size
      ? refuse(
          successMessage(elsewhere.size === 1 ? "successMessage.command.sharedOne" : "successMessage.command.sharedMany", { apiValue0: `${elsewhere.size}` })
        )
      : null;
  }

  /** Path-free preview of the present files a files-only or entity delete would cover. */
  async previewMediaFiles(kind: "movie" | "series", identityId: string, db: Db = this.deps.db) {
    const files = await this.#presentMediaFiles(kind, identityId, db);
    const sizes = files.length
      ? await db
          .selectFrom("file_assets")
          .select(["id", "size_bytes"])
          .where(
            "id",
            "in",
            files.map((file) => file.id)
          )
          .execute()
      : [];
    return {
      fileIds: files.map((file) => file.id),
      count: files.length,
      totalBytes: sizes.reduce((sum, row) => sum + Number(row.size_bytes ?? 0), 0),
    };
  }

  /**
   * Recycle a movie's/series' present files through the journal while keeping the library entry.
   * keepMonitoring (stopMonitoring=false): the item stays monitored and emptied slots return to
   * wanted with no tombstone, so it is searched again. stopMonitoring: the item is unmonitored.
   * Shared files the journal preserves stay linked and present; Safe Mode returns plan_only.
   */
  async recycleMediaFiles(
    kind: "movie" | "series",
    identityId: string,
    opts: {
      stopMonitoring: boolean;
      authorize?: (db: Db) => Promise<void>;
      /** Durable job/actor authority, rechecked at the final source-consuming move. */
      assertActive?: (db: Db) => Promise<void>;
      expectedFileIds?: readonly string[];
      /** Recycle only these present files of the entry (for example one corrupt file). */
      onlyFileIds?: readonly string[];
      /** Content each selected file must still have when recycled (reviewed evidence). */
      expectedContent?: Record<string, MediaIntegritySourceSnapshot>;
    },
    correlationId: string
  ): Promise<MediaDeleteResult> {
    const resourceRef = `${kind}:${identityId}`;
    const present = await this.#presentMediaFiles(kind, identityId);
    const files = opts.onlyFileIds
      ? present.filter((file) => opts.onlyFileIds!.includes(file.id))
      : present;
    if (opts.onlyFileIds && files.length !== new Set(opts.onlyFileIds).size)
      return {
        status: "reconciliation_required",
        filesRecycled: 0,
        stillOnDisk: files.map((file) => file.path),
        reason: "a selected file is no longer a present file of this entry; review again",
        reasonMessage: successDescriptor("successMessage.commandRefusal.5d58e1496a"),
      };
    const refused = await this.#refuseUnreviewedOrShared(kind, identityId, files, opts);
    if (refused) return refused;
    if (opts.onlyFileIds && kind === "series") {
      // A subset recycle serves one episode: a file that now also serves a sibling refuses.
      const links = [
        ...(await this.deps.db
          .selectFrom("episode_file_mappings")
          .select(["file_asset_id as id", "episode_identity_id as episode"])
          .where(
            "file_asset_id",
            "in",
            files.map((file) => file.id)
          )
          .execute()),
        ...(await this.deps.db
          .selectFrom("episode_representation_files as rf")
          .innerJoin("episode_representations as r", "r.id", "rf.representation_id")
          .select(["rf.file_asset_id as id", "r.episode_identity_id as episode"])
          .where(
            "rf.file_asset_id",
            "in",
            files.map((file) => file.id)
          )
          .execute()),
      ];
      const episodesPerFile = new Map<string, Set<string>>();
      for (const link of links)
        episodesPerFile.set(link.id, (episodesPerFile.get(link.id) ?? new Set()).add(link.episode));
      if ([...episodesPerFile.values()].some((episodes) => episodes.size > 1))
        return {
          status: "reconciliation_required",
          filesRecycled: 0,
          stillOnDisk: files.map((file) => file.path),
          reason: "a selected file serves more than one episode; review it in the Workbench",
        reasonMessage: successDescriptor("successMessage.commandRefusal.7b3372c269"),
        };
    }
    await opts.authorize?.(this.deps.db);
    let result: MediaDeleteResult = {
      status: "removed",
      filesRecycled: 0,
      stillOnDisk: [],
      reason: null,
    };
    if (files.length) {
      result = await this.#executeDeletion({
        resourceRef,
        op: `${kind}.delete.files`,
        files,
        ...(opts.expectedContent ? { expectedContent: opts.expectedContent } : {}),
        ...(opts.assertActive ? { assertActive: opts.assertActive } : {}),
        reason: opts.stopMonitoring
          ? `files removed and ${kind} unmonitored`
          : `files removed; ${kind} kept monitored`,
        correlationId,
      });
      if (result.status !== "removed") return result;
    }
    const recycled = files.length
      ? (
          await this.deps.db
            .selectFrom("file_assets")
            .select("id")
            .where(
              "id",
              "in",
              files.map((file) => file.id)
            )
            .where("missing_since", "is not", null)
            .execute()
        ).map((row) => row.id)
      : [];
    const settleFiles = async (trx: Db) => {
      await opts.authorize?.(trx);
      if (kind === "series" && opts.stopMonitoring)
        await setNativeSeriesMonitoring(trx, [identityId], false);
      // A subset recycle re-wants only the slots that held the recycled files; other empty slots
      // (for example a file on an unmounted disk) keep their state.
      const heldRecycled =
        opts.onlyFileIds && recycled.length
          ? (
              await (
                kind === "movie"
                  ? trx
                      .selectFrom("movie_representation_files")
                      .select("representation_id")
                      .where("file_asset_id", "in", recycled)
                  : trx
                      .selectFrom("episode_representation_files")
                      .select("representation_id")
                      .where("file_asset_id", "in", recycled)
              ).execute()
            ).map((row) => row.representation_id)
          : null;
      if (kind === "movie") {
        const editions = trx
          .selectFrom("movie_editions")
          .select("id")
          .where("movie_identity_id", "=", identityId);
        if (recycled.length) {
          await trx
            .deleteFrom("movie_edition_files")
            .where("edition_id", "in", editions)
            .where("file_asset_id", "in", recycled)
            .execute();
          await trx
            .deleteFrom("movie_representation_files")
            .where(
              "representation_id",
              "in",
              trx
                .selectFrom("movie_representations")
                .select("id")
                .where("edition_id", "in", editions)
            )
            .where("file_asset_id", "in", recycled)
            .execute();
        }
        // A slot with no remaining present file is wanted again; monitoring is decided below.
        if (heldRecycled === null || heldRecycled.length)
          await trx
            .updateTable("movie_representations")
            .set({ status: "wanted" })
            .where("edition_id", "in", editions)
            .$if(heldRecycled !== null, (query) => query.where("id", "in", heldRecycled!))
            .where("status", "in", ["filled", "upgradable"])
            .where(({ not, exists, selectFrom }) =>
              not(
                exists(
                  selectFrom("movie_representation_files as rf")
                    .innerJoin("file_assets as f", "f.id", "rf.file_asset_id")
                    .select("rf.file_asset_id")
                    .whereRef("rf.representation_id", "=", "movie_representations.id")
                    .where("f.missing_since", "is", null)
                )
              )
            )
            .execute();
        if (opts.stopMonitoring)
          await trx
            .updateTable("movies")
            .set({ monitored: 0 })
            .where("identity_id", "=", identityId)
            .execute();
      } else {
        const episodes = trx
          .selectFrom("episodes")
          .select("identity_id")
          .where("series_identity_id", "=", identityId);
        if (recycled.length) {
          await trx
            .deleteFrom("episode_file_mappings")
            .where("episode_identity_id", "in", episodes)
            .where("file_asset_id", "in", recycled)
            .execute();
          await trx
            .deleteFrom("episode_representation_files")
            .where(
              "representation_id",
              "in",
              trx
                .selectFrom("episode_representations")
                .select("id")
                .where("episode_identity_id", "in", episodes)
            )
            .where("file_asset_id", "in", recycled)
            .execute();
        }
        if (heldRecycled === null || heldRecycled.length)
          await trx
            .updateTable("episode_representations")
            .set({ status: "wanted" })
            .where("episode_identity_id", "in", episodes)
            .$if(heldRecycled !== null, (query) => query.where("id", "in", heldRecycled!))
            .where("status", "in", ["filled", "upgradable"])
            .where(({ not, exists, selectFrom }) =>
              not(
                exists(
                  selectFrom("episode_representation_files as rf")
                    .innerJoin("file_assets as f", "f.id", "rf.file_asset_id")
                    .select("rf.file_asset_id")
                    .whereRef("rf.representation_id", "=", "episode_representations.id")
                    .where("f.missing_since", "is", null)
                )
              )
            )
            .execute();
      }
    };
    if (kind === "series" && opts.stopMonitoring)
      await withRepresentationWrite(this.deps.db, settleFiles);
    else await this.deps.db.transaction().execute(settleFiles);
    // Preserved shared files stay linked to this entry, so their library claim must stay active.
    const keptShared = files.map((file) => file.id).filter((id) => !recycled.includes(id));
    if (result.planId)
      await this.deps.deletion.finalize(result.planId, { keepClaimsFor: keptShared });
    await this.deps.events.append(`${kind}.files.removed`, {
      correlationId,
      resourceRef,
      payload: {
        stopMonitoring: opts.stopMonitoring,
        planId: result.planId ?? null,
        filesRecycled: result.filesRecycled,
        sharedPreserved: result.sharedPreserved ?? [],
      },
    });
    return result;
  }

  async #recordOperatorTombstone(input: MediaDeletionTombstone): Promise<string> {
    return this.deps.tombstones.record({
      resourceRef: input.resourceRef,
      identityId: input.identityId,
      representationSlot: input.representationSlot,
      title: input.title,
      year: input.year,
      reason: "operator_deleted",
      detail: input.detail,
      createdBy: input.createdBy,
    });
  }

  async #executeDeletion(input: {
    assertActive?: (db: Db) => Promise<void>;
    targetWitness?: DeletionTargetWitness;
    /** ledger #279 / #42: the explicit rendition release; its plan id becomes the plan's id */
    representationRelease?: MusicRepresentationRelease;
    expectedContent?: Record<string, MediaIntegritySourceSnapshot>;
    resourceRef: string;
    op: string;
    files: { id: string; path: string }[];
    reason: string;
    correlationId: string;
    context?: Record<string, unknown>;
    /** all-or-nothing: any file the plan would not exclusively recycle stops the whole plan */
    requireExclusive?: boolean;
  }): Promise<MediaDeleteResult> {
    // Planning is deliberately before destructive authorization: Safe Mode must persist and expose
    // the exact dry-run while performing zero filesystem operations.
    let plan;
    try {
      plan = await this.deps.deletion.createPlan({
        ...(input.targetWitness ? { targetWitness: input.targetWitness } : {}),
        ...(input.expectedContent ? { expectedContent: input.expectedContent } : {}),
        ...(input.representationRelease
          ? {
              representationRelease: input.representationRelease,
              planId: input.representationRelease.planId,
            }
          : {}),
        resourceRef: input.resourceRef,
        files: input.files,
        correlationId: input.correlationId,
      });
    } catch (error) {
      if (!(error instanceof DeletionTargetConflict)) throw error;
      return {
        status: "reconciliation_required",
        filesRecycled: 0,
        stillOnDisk: input.files.map((file) => file.path),
        reason: error.message,
        reasonMessage: (error as PresentedDeletionConflict).reasonMessage,
      };
    }
    if (input.requireExclusive && plan.files.some((file) => file.action !== "recycle")) {
      const reason =
        "A file of this unit still has another owner or ambiguous ownership, so Mediarr recycled nothing and kept it for review.";
      await this.deps.deletion.markNeedsReview(plan.id, reason);
      return {
        status: "reconciliation_required",
        filesRecycled: 0,
        stillOnDisk: input.files.map((file) => file.path),
        reason,
        reasonMessage: successDescriptor("successMessage.commandRefusal.8979afd019"),
        planId: plan.id,
        sharedPreserved: plan.files
          .filter((file) => file.action === "preserve_shared")
          .map((file) => file.path),
      };
    }
    const decision = await this.deps.guard.authorize(input.op, "destructive");
    if (decision.planOnly || !decision.allowed) {
      await this.deps.events.append("mutation.suppressed", {
        correlationId: input.correlationId,
        resourceRef: input.resourceRef,
        payload: {
          op: input.op,
          mode: decision.mode,
          reason: decision.reason,
          planId: plan.id,
          ...(input.context ?? {}),
        },
      });
      return {
        status: "plan_only",
        filesRecycled: 0,
        stillOnDisk: input.files.map((file) => file.path),
        reason: decision.reason,
        ...(decision.reasonMessage ? { reasonMessage: decision.reasonMessage } : {}),
        planId: plan.id,
      };
    }
    const execution = await this.deps.deletion.execute(plan.id, input.reason,
      input.assertActive ? { assertActive: () => input.assertActive!(this.deps.db) } : {});
    if (execution.status !== "completed") {
      await this.deps.events.append("storage.deletion.reconciliation_required", {
        correlationId: input.correlationId,
        resourceRef: input.resourceRef,
        payload: {
          op: input.op,
          planId: plan.id,
          reason: execution.reason,
          unresolvedFiles: execution.unresolvedFiles,
          ...(input.context ?? {}),
        },
      });
      return {
        status: "reconciliation_required",
        filesRecycled: execution.recycledFiles.length,
        stillOnDisk: execution.unresolvedFiles,
        reason: execution.reason ?? "deletion journal needs review",
        reasonMessage: execution.reason == null ? successDescriptor("successMessage.command.journalReview") : undefined,
        planId: plan.id,
        sharedPreserved: execution.preservedSharedFiles,
      };
    }
    return {
      status: "removed",
      filesRecycled: execution.recycledFiles.length,
      stillOnDisk: [],
      reason: null,
      planId: plan.id,
      sharedPreserved: execution.preservedSharedFiles,
    };
  }

  async #deleteMedia(input: {
    authorize?: ((db: Db) => Promise<void>) | undefined;
    kind: "movie" | "series";
    identityId: string;
    deleteFiles: boolean;
    files: { id: string; path: string }[];
    correlationId: string;
    tombstone: MediaDeletionTombstone;
    removeEntity: () => Promise<void>;
  }): Promise<MediaDeleteResult> {
    const resourceRef = `${input.kind}:${input.identityId}`;
    let deletionResult: MediaDeleteResult | undefined;
    await input.authorize?.(this.deps.db);
    if (input.deleteFiles) {
      deletionResult = await this.#executeDeletion({
        resourceRef,
        op: `${input.kind}.delete`,
        files: input.files,
        reason: `removed via ${input.kind}-compat`,
        correlationId: input.correlationId,
      });
      if (deletionResult.status !== "removed") return deletionResult;
    }
    // Persist the deliberate-deletion fence before removing the entity. If entity deletion fails,
    // the fence still prevents a monitor/list sync from silently recreating the user's deletion.
    await input.authorize?.(this.deps.db);
    const tombstoneId = await this.#recordOperatorTombstone(input.tombstone);
    // deleteFiles=false (keep files) OR all files recycled: remove the library entity.
    await input.removeEntity();
    if (deletionResult?.planId) await this.deps.deletion.finalize(deletionResult.planId);
    await this.deps.events.append(`${input.kind}.removed`, {
      correlationId: input.correlationId,
      resourceRef,
      payload: {
        deleteFiles: input.deleteFiles,
        planId: deletionResult?.planId ?? null,
        tombstoneId,
        sharedPreserved: deletionResult?.sharedPreserved ?? [],
      },
    });
    return deletionResult
      ? { ...deletionResult, tombstoneId }
      : { status: "removed", filesRecycled: 0, stillOnDisk: [], reason: null, tombstoneId };
  }
}
