import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { MediaIntegritySourceSnapshot } from "@mediarr/storage";
import { classifyCorruptionAsset, persistedFullDecodeCorruption } from "./corruptionEvidence.js";
import type { Runtime } from "./runtime.js";
import { assertIntegrityRepairActor } from "./integrityRepairAuthority.js";
import { isAdultFile } from "./adultScope.js";

/**
 * Corruption repair (Library Integrity): a file with FRESH full-decode corruption evidence is
 * recycled on its own — recoverable for the recycle-bin retention — while its Movie or episode
 * stays monitored, so the normal missing-file Hunt searches for a replacement. Semantic evidence
 * never deletes anything by itself: the operator reviews the exact file, the review is
 * HMAC-bound to its revision, and execution re-proves the evidence, ownership and runtime mode
 * through the guarded command boundary (shared files refuse; Safe Mode is plan-only).
 */
type RepairRuntime = Pick<Runtime, "commands" | "mode" | "authorizeDatabaseMutation" | "workbench">;

const RECYCLE_RETENTION_DAYS = 14;
const reviewKey = randomBytes(32);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sign = (review: unknown) =>
  createHmac("sha256", reviewKey).update(JSON.stringify(review)).digest("hex");
const runtimeDenied = "Library changes are disabled in the current runtime mode";
const conflict = (message: ConstructorParameters<typeof AppError>[1]) => new AppError(ErrorCode.CONFLICT, message, 409);

export const corruptionRepairRequestSchema = z
  .object({
    version: z.literal(1),
    expectedRevision: z.string().regex(/^[0-9a-f]{64}$/),
    reviewToken: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export interface CorruptionRepairReview {
  version: 1;
  assetId: string;
  owner: {
    kind: "movie" | "series";
    identityId: string;
    title: string;
    year: number | null;
    episode: { identityId: string; seasonNumber: number; episodeNumber: number } | null;
  };
  file: { domain: string | null; relativePath: string; sizeBytes: number };
  runtime: { canMutate: boolean; filesPlanOnly: boolean; reason: string | null };
  recycleRetentionDays: number;
  revision: string;
  reviewToken: string;
}

async function owners(db: Db, assetId: string) {
  const movies = await db
    .selectFrom("movie_editions as e")
    .select("e.movie_identity_id as id")
    .where((eb) =>
      eb.or([
        eb.exists(
          eb
            .selectFrom("movie_edition_files as mf")
            .select("mf.file_asset_id")
            .whereRef("mf.edition_id", "=", "e.id")
            .where("mf.file_asset_id", "=", assetId)
        ),
        eb.exists(
          eb
            .selectFrom("movie_representation_files as rf")
            .innerJoin("movie_representations as r", "r.id", "rf.representation_id")
            .select("rf.file_asset_id")
            .whereRef("r.edition_id", "=", "e.id")
            .where("rf.file_asset_id", "=", assetId)
        ),
      ])
    )
    .execute();
  const episodes = await db
    .selectFrom("episodes as ep")
    .select(["ep.identity_id", "ep.series_identity_id", "ep.season_number", "ep.episode_number"])
    .where((eb) =>
      eb.or([
        eb.exists(
          eb
            .selectFrom("episode_file_mappings as m")
            .select("m.file_asset_id")
            .whereRef("m.episode_identity_id", "=", "ep.identity_id")
            .where("m.file_asset_id", "=", assetId)
        ),
        eb.exists(
          eb
            .selectFrom("episode_representation_files as rf")
            .innerJoin("episode_representations as r", "r.id", "rf.representation_id")
            .select("rf.file_asset_id")
            .whereRef("r.episode_identity_id", "=", "ep.identity_id")
            .where("rf.file_asset_id", "=", assetId)
        ),
      ])
    )
    .execute();
  return {
    movieIds: [...new Set(movies.map((row) => row.id))],
    episodes: [...new Map(episodes.map((row) => [row.identity_id, row])).values()],
  };
}

export type CorruptionRepairRuntime = RepairRuntime;

export interface CorruptionRepairEvidence {
  review: CorruptionRepairReview;
  evidenceSource: MediaIntegritySourceSnapshot;
  /** Internal server path of the reviewed file; never returned by an API. */
  assetPath: string;
}

/**
 * Read-only: the current corruption-repair evidence for one file. Shared by the legacy review/confirm
 * endpoints and the generic Integrity repair executor's `corruption.recycle` finding class.
 */
export async function readCorruptionRepair(
  db: Db,
  runtime: RepairRuntime,
  assetId: string,
  actorUserId: string
): Promise<CorruptionRepairEvidence> {
  if (!z.string().uuid().safeParse(assetId).success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_file_identity_a808058f09"), 400);
  const actor = await db
    .selectFrom("users")
    .select(["role", "disabled_at"])
    .where("id", "=", actorUserId)
    .executeTakeFirst();
  if (!actor || actor.role !== "admin" || actor.disabled_at !== null)
    throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
  const asset = await db
    .selectFrom("file_assets")
    .select(["id", "path", "media_info", "size_bytes"])
    .where("id", "=", assetId)
    .where("missing_since", "is", null)
    .executeTakeFirst();
  if (!asset) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.file_not_found_3521021a2e"), 404);
  const libraryRoots = runtime.workbench.roots().filter((root) => root.kind === "library");
  const finding = await classifyCorruptionAsset(asset, libraryRoots);
  if (!finding) throw conflict(applicationMessage("apiMessage.this_file_has_no_full_3e7cbf6521"));
  if (finding.status !== "reviewable")
    throw conflict(
      finding.status === "stale"
        ? "The corruption evidence is stale for the current file; re-check it before repairing"
        : "The file is not available inside a registered library root"
    );
  const { movieIds, episodes } = await owners(db, assetId);
  const seriesIds = [...new Set(episodes.map((episode) => episode.series_identity_id))];
  if (movieIds.length + seriesIds.length === 0)
    throw conflict(applicationMessage("apiMessage.this_file_is_not_linked_2ce55d12d4"));
  if (movieIds.length + seriesIds.length > 1 || episodes.length > 1)
    throw conflict(applicationMessage("apiMessage.this_file_is_shared_by_8159af14f6"));
  let owner: CorruptionRepairReview["owner"];
  if (movieIds.length) {
    const movie = await db
      .selectFrom("movies")
      .select(["title", "year"])
      .where("identity_id", "=", movieIds[0]!)
      .executeTakeFirstOrThrow();
    owner = {
      kind: "movie",
      identityId: movieIds[0]!,
      title: movie.title,
      year: movie.year ?? null,
      episode: null,
    };
  } else {
    const episode = episodes[0]!;
    const series = await db
      .selectFrom("series")
      .select(["title", "year"])
      .where("identity_id", "=", episode.series_identity_id)
      .executeTakeFirstOrThrow();
    owner = {
      kind: "series",
      identityId: episode.series_identity_id,
      title: series.title,
      year: series.year ?? null,
      episode: {
        identityId: episode.identity_id,
        seasonNumber: episode.season_number,
        episodeNumber: episode.episode_number,
      },
    };
  }
  const semantics = await runtime.mode.semantics();
  const canMutate = (await runtime.authorizeDatabaseMutation(db, `${owner.kind}.delete`)) !== null;
  const review = {
    version: 1 as const,
    assetId,
    owner,
    file: {
      domain: finding.domain ?? null,
      relativePath: finding.relativePath ?? "",
      sizeBytes: asset.size_bytes ?? 0,
    },
    runtime: {
      canMutate,
      filesPlanOnly: !semantics.allowsDestructive,
      reason: canMutate
        ? semantics.allowsDestructive
          ? null
          : "Safe Mode: the repair is planned only; nothing is recycled"
        : runtimeDenied,
    },
    recycleRetentionDays: RECYCLE_RETENTION_DAYS,
    revision: digest({ assetId, path: asset.path, media: asset.media_info, owner }),
  };
  // Fresh evidence: its recorded source equals the current bytes; it stays server-side.
  const evidenceSource = persistedFullDecodeCorruption(asset.media_info)!.source;
  return {
    review: { ...review, reviewToken: sign(review) },
    evidenceSource,
    assetPath: asset.path,
  };
}

export async function reviewCorruptionRepair(
  db: Db,
  runtime: RepairRuntime,
  assetId: string,
  actorUserId: string
): Promise<CorruptionRepairReview> {
  return (await readCorruptionRepair(db, runtime, assetId, actorUserId)).review;
}

/** Recycles exactly the reviewed corrupt file through the guarded command boundary. */
export async function confirmCorruptionRepair(
  db: Db,
  runtime: RepairRuntime,
  assetId: string,
  actorUserId: string,
  rawRequest: unknown,
  correlationId: string
) {
  const parsed = corruptionRepairRequestSchema.safeParse(rawRequest);
  if (!parsed.success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_corruption_repair_request_7fa41fb182"), 400);
  const { review: current, evidenceSource } = await readCorruptionRepair(
    db,
    runtime,
    assetId,
    actorUserId
  );
  if (
    current.revision !== parsed.data.expectedRevision ||
    !timingSafeEqual(
      Buffer.from(current.reviewToken, "hex"),
      Buffer.from(parsed.data.reviewToken, "hex")
    )
  )
    throw conflict(applicationMessage("apiMessage.the_file_or_its_evidence_8395c15058"));
  if (!current.runtime.canMutate) throw new AppError(ErrorCode.EFFECT_DENIED, runtimeDenied, 503);
  const result = await recycleReviewedCorruptFile(runtime, current, evidenceSource, correlationId,
    async (connection) => assertIntegrityRepairActor(connection, actorUserId, await isAdultFile(connection, assetId)));
  return {
    version: 1 as const,
    status: result.status,
    filesRecycled: result.filesRecycled,
    // Paths stay server-side; the operator sees counts only.
    filesStillOnDisk: result.stillOnDisk.length,
    // Fixed text: command reasons can name filesystem paths.
    reason:
      result.status === "removed"
        ? null
        : result.status === "plan_only"
          ? "Safe Mode: the repair was planned only; nothing was recycled"
          : "The file changed, is shared or could not be recycled safely; review it again",
  };
}

/**
 * The one corruption-repair effect: recycle exactly the reviewed file through the guarded command
 * boundary (ownership/shared-file refusal, recycle journal, content binding to the evidence bytes,
 * Safe Mode plan-only). Used by the legacy confirm endpoint and the generic repair executor.
 */
export async function recycleReviewedCorruptFile(
  runtime: RepairRuntime,
  current: CorruptionRepairReview,
  evidenceSource: MediaIntegritySourceSnapshot,
  correlationId: string,
  assertActive?: (db: Db) => Promise<void>
) {
  const authorize = async (connection: Db) => {
    await assertActive?.(connection);
    if (!(await runtime.authorizeDatabaseMutation(connection, `${current.owner.kind}.delete`)))
      throw new AppError(ErrorCode.EFFECT_DENIED, runtimeDenied, 503);
  };
  return runtime.commands.recycleMediaFiles(
    current.owner.kind,
    current.owner.identityId,
    {
      stopMonitoring: false,
      authorize,
      assertActive: authorize,
      onlyFileIds: [current.assetId],
      expectedFileIds: [current.assetId],
      // Bound to the exact bytes the corruption evidence described, up to the recycle itself.
      expectedContent: { [current.assetId]: evidenceSource },
    },
    correlationId
  );
}
