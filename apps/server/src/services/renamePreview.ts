import { applicationMessage } from "@mediarr/contracts/api-messages";
import { VideoRootPolicyRefusal } from "./videoRootPolicyError.js";
import { observeRootMoveTransfer, type RootMoveTransfer } from "./rootMoveTransfer.js";
import { lstat, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { isPostgresDb, type Db, type FileAssetsTable } from "@mediarr/database";
import {
  AppError,
  ErrorCode,
  musicOrganizationPageQuerySchema,
  musicOrganizationPageSchema,
} from "@mediarr/contracts";
import {
  MovieRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  SeriesRepository,
  resolveVideoSlot,
  readSeriesEpisodeOrderNumbers,
  episodeOrderNaming,
  EpisodeOrderNeedsReviewError,
} from "@mediarr/domain";
import { caseFoldKey, DEFAULT_TEMPLATES, NamingEngine, namingMediaInfo, namingOptionsFromSettings } from "@mediarr/naming";
import { parseRelease } from "@mediarr/release-engine";
import { containPath, isWithin } from "@mediarr/storage";
import type { Runtime } from "./runtime.js";
import { getSeriesOptions } from "./series-options.js";
import { finishRenameCompanions, type RenamePreviewCompanion } from "./renameCompanions.js";
import { previewMusicRename } from "./musicRename.js";
import {
  readMusicOrganizationScope,
  applyMusicOrganizationCollisions,
  type MusicOrganizationScope,
} from "./musicOrganization.js";
import { releaseGroupOverrides } from "./fileReleaseGroupOverride.js";
import { AdultRepository, adultItemRef, parseAdultItemRef } from "@mediarr/adult";
import { adultRenameRoot } from "./adultRename.js";
import {
  ROOT_MOVE_WARNINGS,
  resolveRootMoveTarget,
  rootMoveDomain,
  rootMoveLandingRoots,
  rootsNest,
  reviewRootOverride,
  type RootOverrideAction,
  type RootOverrideMoveEvidence,
  rootMoveRowSelected,
  type RootMoveTarget,
} from "./rootMove.js";

export type RenamePreviewStatus = "ready" | "unchanged" | "needs_review";

export interface RenamePreviewRow {
  fileAssetId: string;
  currentPath: string;
  proposedPath: string | null;
  status: RenamePreviewStatus;
  representation: string | null;
  quality: string | null;
  releaseGroup: string | null;
  warnings: string[];
  companions: RenamePreviewCompanion[];
  companionsTruncated: boolean;
}

export interface RenamePreviewResult {
  resourceRef: string;
  previewOnly: true;
  totalFiles: number;
  rows: RenamePreviewRow[];
  truncated: boolean;
}
/** G8: a read-only root-folder move preview; rows are targets under the chosen root folder. */
export interface RootMovePreviewResult extends RenamePreviewResult {
  targetRoot: Pick<RootMoveTarget, "id" | "label" | "path">;
  transfer: RootMoveTransfer;
  override?: RootOverrideMoveEvidence;
}
export interface MusicOrganizationReviewContext {
  db: Db;
  scope: MusicOrganizationScope;
  preview: RenamePreviewResult;
}

type TemplateConfig = Record<keyof typeof DEFAULT_TEMPLATES, string>;
type FileProvenance = { releaseTitle: string | null; releaseGroup: string | null };

const renamedProvenance = z.object({
  version: z.literal(1),
  fileAsset: z.object({
    id: z.string(),
    device_id: z.string(),
    inode: z.string(),
    size_bytes: z.number(),
  }),
  row: z.object({ proposedPath: z.string(), releaseGroup: z.string().nullable() }),
});
const renamedReceipt = z.object({
  targetReceipt: z.object({
    type: z.literal("file"),
    deviceId: z.string(),
    inode: z.string(),
    sizeBytes: z.number(),
  }),
});

const PREVIEW_QUERY_PAGE = 250;
const PREVIEW_BINDING_LIMIT = 5000;

/** Query/concurrency budget, never a whole-title cardinality limit. */
async function previewPages<T, R>(items: T[], read: (page: T[]) => Promise<R[]>): Promise<R[]> {
  const rows: R[] = [];
  for (let offset = 0; offset < items.length; offset += PREVIEW_QUERY_PAGE)
    rows.push(...await read(items.slice(offset, offset + PREVIEW_QUERY_PAGE)));
  return rows;
}

/** Read the canonical representation graph without rewriting the aggregate compatibility DTOs. */
async function representationPreviewBindings(db: Db, domain: "movie" | "series", id: string) {
  const rows = await (domain === "movie"
    ? db.selectFrom("movie_representation_files as f").innerJoin("movie_representations as r", "r.id", "f.representation_id")
      .innerJoin("movie_editions as e", "e.id", "r.edition_id").innerJoin("file_assets as a", "a.id", "f.file_asset_id")
      .select(["f.file_asset_id as fileId", "e.id as ownerId"]).where("e.movie_identity_id", "=", id).where("a.missing_since", "is", null)
      .distinct().orderBy("fileId").orderBy("ownerId").limit(PREVIEW_BINDING_LIMIT + 1).execute()
    : db.selectFrom("episode_representation_files as f").innerJoin("episode_representations as r", "r.id", "f.representation_id")
      .innerJoin("episodes as e", "e.identity_id", "r.episode_identity_id").innerJoin("file_assets as a", "a.id", "f.file_asset_id")
      .select(["f.file_asset_id as fileId", "e.identity_id as ownerId"]).where("e.series_identity_id", "=", id).where("a.missing_since", "is", null)
      .distinct().orderBy("fileId").orderBy("ownerId").limit(PREVIEW_BINDING_LIMIT + 1).execute());
  if (rows.length > PREVIEW_BINDING_LIMIT) throw new VideoRootPolicyRefusal("VIDEO_ROOT_FILE_REVIEW_LIMIT");
  return rows;
}

function usesToken(templates: string[], token: string): boolean {
  const needle = `{${token}`;
  return templates.some((template) => template.includes(needle));
}

function normalizedPath(value: string): string {
  return path.posix.normalize(value.replace(/\\/g, "/"));
}

/** Draft template values for a Change Planner projection; never persisted. */
export type NamingTemplateDraft = Partial<Record<keyof typeof DEFAULT_TEMPLATES, string>>;

async function namingConfiguration(
  db: Db,
  draft: NamingTemplateDraft = {}
): Promise<{
  engine: NamingEngine;
  templates: TemplateConfig;
}> {
  const rows = await db
    .selectFrom("app_settings")
    .select(["key", "value"])
    .where("key", "like", "naming.%")
    .execute();
  const overrides: Partial<Record<keyof typeof DEFAULT_TEMPLATES, string>> = {};
  for (const row of rows) {
    const key = row.key.slice("naming.".length) as keyof typeof DEFAULT_TEMPLATES;
    if (Object.hasOwn(DEFAULT_TEMPLATES, key)) overrides[key] = row.value;
  }
  for (const [key, value] of Object.entries(draft))
    if (Object.hasOwn(DEFAULT_TEMPLATES, key) && typeof value === "string")
      overrides[key as keyof typeof DEFAULT_TEMPLATES] = value;
  const templates: TemplateConfig = { ...DEFAULT_TEMPLATES, ...overrides };
  return { engine: new NamingEngine({ templates: overrides, ...namingOptionsFromSettings(rows) }), templates };
}

async function placementMode(db: Db): Promise<"split" | "merged"> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", "representation.placement")
    .executeTakeFirst();
  return row?.value === "merged" ? "merged" : "split";
}

async function provenanceByAsset(
  db: Db,
  files: FileAssetsTable[]
): Promise<Map<string, FileProvenance>> {
  if (files.length === 0) return new Map();
  if (files.length > PREVIEW_QUERY_PAGE)
    return new Map(await previewPages(files, async page => [...await provenanceByAsset(db, page)]));
  const filesByPath = new Map(files.map((file) => [file.path, file]));
  const rows = await db
    .selectFrom("file_operations")
    .innerJoin("grabs", "grabs.import_plan_id", "file_operations.plan_id")
    .select([
      "file_operations.target_path as target_path",
      "file_operations.expected as expected",
      "grabs.release_title as release_title",
      "grabs.grabbed_at as grabbed_at",
    ])
    .where("file_operations.target_path", "in", [...filesByPath.keys()])
    .where("file_operations.state", "=", "done")
    .orderBy("grabs.grabbed_at", "desc")
    .execute();
  const result = new Map<string, FileProvenance>();
  for (const row of rows) {
    const file = row.target_path ? filesByPath.get(row.target_path) : undefined;
    if (!file || result.has(file.id)) continue;
    // A reused path is not provenance. Only an executor's target-object receipt binds this import.
    let expected: unknown;
    try {
      expected = JSON.parse(row.expected);
    } catch {
      continue;
    }
    if (!expected || typeof expected !== "object" || !("targetReceipt" in expected)) continue;
    const receipt = expected.targetReceipt;
    if (
      !receipt ||
      typeof receipt !== "object" ||
      !("type" in receipt) ||
      receipt.type !== "file" ||
      !("deviceId" in receipt) ||
      receipt.deviceId !== file.device_id ||
      !("inode" in receipt) ||
      receipt.inode !== file.inode ||
      !("sizeBytes" in receipt) ||
      receipt.sizeBytes !== file.size_bytes
    )
      continue;
    const parsed = parseRelease(row.release_title);
    result.set(file.id, {
      releaseTitle: row.release_title,
      releaseGroup: parsed.releaseGroup ?? null,
    });
  }
  const corrections = await releaseGroupOverrides(db, files);
  const renamed = await db
    .selectFrom("rename_operations")
    .innerJoin("file_operations", "file_operations.plan_id", "rename_operations.plan_id")
    .select([
      "rename_operations.payload",
      "file_operations.expected",
      "file_operations.target_path",
    ])
    .where(
      "rename_operations.file_asset_id",
      "in",
      files.map((file) => file.id)
    )
    .where("rename_operations.status", "=", "completed")
    .where("file_operations.state", "=", "done")
    .where("file_operations.kind", "=", "place")
    .orderBy("rename_operations.updated_at", "desc")
    .limit(2500)
    .execute();
  for (const operation of renamed) {
    try {
      const proof = renamedProvenance.parse(JSON.parse(operation.payload));
      const receipt = renamedReceipt.parse(JSON.parse(operation.expected)).targetReceipt;
      const file = operation.target_path ? filesByPath.get(operation.target_path) : undefined;
      if (
        !file ||
        result.has(file.id) ||
        proof.fileAsset.id !== file.id ||
        proof.row.proposedPath !== file.path ||
        proof.fileAsset.device_id !== file.device_id ||
        proof.fileAsset.inode !== file.inode ||
        proof.fileAsset.size_bytes !== Number(file.size_bytes) ||
        receipt.deviceId !== file.device_id ||
        receipt.inode !== file.inode ||
        receipt.sizeBytes !== Number(file.size_bytes)
      )
        continue;
      // A rename made while a since-cleared correction was live carries the operator's group,
      // not the import's: it is not provenance.
      if (proof.row.releaseGroup && corrections.cleared.get(file.id)?.has(proof.row.releaseGroup))
        continue;
      result.set(file.id, { releaseTitle: null, releaseGroup: proof.row.releaseGroup });
    } catch {
      /* Unverifiable history never supplies naming evidence. */
    }
  }
  // An audited operator correction bound to these exact bytes outranks grab provenance.
  for (const [fileId, releaseGroup] of corrections.live)
    result.set(fileId, { releaseTitle: result.get(fileId)?.releaseTitle ?? null, releaseGroup });
  return result;
}

type FileContext = { file: FileAssetsTable; rootPath: string; targetRootPath?: string };
type MoveTarget = Pick<RootMoveTarget, "id" | "path"> & {
  override?: Omit<RootOverrideMoveEvidence, "fileAssetIds">;
};

async function verifyCurrentFile(row: RenamePreviewRow, context: FileContext): Promise<void> {
  try {
    if (!(await stat(context.rootPath)).isDirectory()) throw new Error("Not a directory");
  } catch {
    row.warnings.push("The library root is unavailable or could not be verified on disk.");
    return;
  }
  if (context.targetRootPath) {
    try {
      if (!(await stat(context.targetRootPath)).isDirectory()) throw new Error("Not a directory");
    } catch {
      row.warnings.push("The target root folder is unavailable or could not be verified on disk.");
      return;
    }
  }
  try {
    const roots = [
      { id: "preview", kind: "library" as const, path: context.rootPath, writable: false },
    ];
    const targetRoots = context.targetRootPath
      ? [{ id: "preview", kind: "library" as const, path: context.targetRootPath, writable: false }]
      : roots;
    await containPath(row.currentPath, roots);
    if (row.proposedPath) await containPath(row.proposedPath, targetRoots);
    const current = await lstat(row.currentPath, { bigint: true });
    const file = context.file;
    if (
      !current.isFile() ||
      String(current.dev) !== file.device_id ||
      String(current.ino) !== file.inode ||
      Number(current.size) !== file.size_bytes ||
      new Date(Number(current.mtimeMs)).toISOString() !== file.mtime
    ) {
      row.warnings.push("The current source file identity no longer matches the library record.");
    }
  } catch {
    row.warnings.push(
      "The current source or target containment could not be verified safely on disk."
    );
  }
}

async function finishRows(
  db: Db,
  rows: RenamePreviewRow[],
  contexts: Map<string, FileContext>,
  includeCompanions = true
): Promise<RenamePreviewRow[]> {
  await previewPages(rows, page => Promise.all(page.map((row) => verifyCurrentFile(row, contexts.get(row.fileAssetId)!))));
  const proposed = new Map<string, RenamePreviewRow[]>();
  const current = new Map<string, RenamePreviewRow>();
  for (const row of rows) {
    current.set(caseFoldKey(normalizedPath(row.currentPath)), row);
    if (!row.proposedPath) continue;
    const key = caseFoldKey(normalizedPath(row.proposedPath));
    const group = proposed.get(key) ?? [];
    group.push(row);
    proposed.set(key, group);
  }

  for (const group of proposed.values()) {
    if (group.length <= 1) continue;
    for (const row of group)
      row.warnings.push("Multiple files would resolve to the same target path.");
  }

  const proposedPaths = [
    ...new Set(rows.flatMap((row) => (row.proposedPath ? [row.proposedPath] : []))),
  ];
  const occupied =
    proposedPaths.length === 0
      ? []
      : await previewPages(proposedPaths, paths => db
          .selectFrom("file_assets")
          .select(["id", "path"])
          .where("path", "in", paths)
          .where("missing_since", "is", null)
          .execute());
  const occupiedByPath = new Map(occupied.map((asset) => [normalizedPath(asset.path), asset.id]));
  const filesystemTargets = await previewPages(rows, page => Promise.all(
    page.map(async (row) => {
      if (!row.proposedPath) return { row, exists: false, unverifiable: false };
      const currentPath = normalizedPath(row.currentPath);
      const proposedPath = normalizedPath(row.proposedPath);
      if (currentPath === proposedPath) return { row, exists: false, unverifiable: false };
      try {
        await lstat(row.proposedPath);
        return { row, exists: true, unverifiable: false };
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          (error as NodeJS.ErrnoException).code === "ENOENT"
        )
          return { row, exists: false, unverifiable: false };
        return { row, exists: false, unverifiable: true };
      }
    })
  ));
  const filesystemState = new Map(filesystemTargets.map((entry) => [entry.row.fileAssetId, entry]));

  for (const row of rows) {
    if (!row.proposedPath) {
      row.status = "needs_review";
      continue;
    }
    const normalizedTarget = normalizedPath(row.proposedPath);
    const targetKey = caseFoldKey(normalizedTarget);
    const occupant = current.get(targetKey);
    if (
      occupant &&
      occupant.fileAssetId !== row.fileAssetId &&
      normalizedPath(occupant.currentPath) !== normalizedPath(row.currentPath)
    ) {
      row.warnings.push("The proposed target is currently occupied by another mapped media file.");
    }
    const globalOccupantId = occupiedByPath.get(normalizedTarget);
    if (globalOccupantId && globalOccupantId !== row.fileAssetId) {
      row.warnings.push(
        "The proposed target is already registered to another current library file."
      );
    }
    const diskState = filesystemState.get(row.fileAssetId);
    if (diskState?.exists) {
      row.warnings.push("The proposed target already exists on disk outside this mapped file.");
    } else if (diskState?.unverifiable) {
      row.warnings.push("The proposed target could not be verified safely on disk.");
    }
    if (row.warnings.length > 0) row.status = "needs_review";
    else if (normalizedPath(row.currentPath) === normalizedPath(row.proposedPath))
      row.status = "unchanged";
    else row.status = "ready";
  }
  if (includeCompanions)
    await finishRenameCompanions(
      db,
      rows,
      new Map(
        [...contexts].map(([id, context]) => [
          id,
          context.targetRootPath
            ? { source: context.rootPath, target: context.targetRootPath }
            : context.rootPath,
        ])
      )
    );
  return rows;
}

function movieEvidenceWarnings(input: {
  templates: string[];
  file: FileAssetsTable;
  releaseGroup: string | null;
  imdbId: string | null;
  tmdbId: string | null;
}): string[] {
  const warnings: string[] = [];
  if (usesToken(input.templates, "Quality") && !input.file.import_quality)
    warnings.push(
      "Stored import quality is unavailable; current filename parsing is intentionally not used."
    );
  if (usesToken(input.templates, "ReleaseGroup") && !input.releaseGroup)
    warnings.push("Original release-group provenance is unavailable for this file.");
  if (usesToken(input.templates, "MediaInfo") && !namingMediaInfo(input.file.media_info))
    warnings.push("Media analysis of this file is not available yet for the MediaInfo tokens.");
  if (usesToken(input.templates, "ImdbId") && !input.imdbId)
    warnings.push("IMDb identity is unavailable for the active naming template.");
  if (usesToken(input.templates, "TmdbId") && !input.tmdbId)
    warnings.push("TMDB identity is unavailable for the active naming template.");
  return warnings;
}

function adultEvidenceWarnings(input: {
  templates: string[];
  file: FileAssetsTable;
  releaseGroup: string | null;
  releaseDate: string | null;
  studio: string | null;
  performers: string[];
}): string[] {
  const warnings: string[] = [];
  if (usesToken(input.templates, "Quality") && !input.file.import_quality)
    warnings.push(
      "Stored import quality is unavailable; current filename parsing is intentionally not used."
    );
  if (usesToken(input.templates, "ReleaseGroup") && !input.releaseGroup)
    warnings.push("Original release-group provenance is unavailable for this file.");
  if (usesToken(input.templates, "MediaInfo") && !namingMediaInfo(input.file.media_info))
    warnings.push("Media analysis of this file is not available yet for the MediaInfo tokens.");
  if (
    (usesToken(input.templates, "Date") || usesToken(input.templates, "Year")) &&
    !input.releaseDate
  )
    warnings.push("The release date is unavailable for the active naming template.");
  // {Network} is deliberately not checked: no adult data model carries a network, so the importer
  // and this preview both render it empty; warning on it would block every such template forever.
  if (usesToken(input.templates, "Studio") && !input.studio)
    warnings.push("The studio is unavailable for the active naming template.");
  if (usesToken(input.templates, "Performers") && input.performers.length === 0)
    warnings.push("No performers are linked for the active naming template.");
  return warnings;
}

function episodeEvidenceWarnings(input: {
  templates: string[];
  file: FileAssetsTable;
  releaseGroup: string | null;
  kind: "standard" | "anime" | "daily";
  airDate: string | null;
  absoluteEpisodes: Array<number | null>;
}): string[] {
  const warnings: string[] = [];
  if (usesToken(input.templates, "Quality") && !input.file.import_quality)
    warnings.push(
      "Stored import quality is unavailable; current filename parsing is intentionally not used."
    );
  if (usesToken(input.templates, "ReleaseGroup") && !input.releaseGroup)
    warnings.push("Original release-group provenance is unavailable for this file.");
  if (usesToken(input.templates, "MediaInfo") && !namingMediaInfo(input.file.media_info))
    warnings.push("Media analysis of this file is not available yet for the MediaInfo tokens.");
  if (
    input.kind === "daily" &&
    (usesToken(input.templates, "AirDate") || usesToken(input.templates, "Episodes")) &&
    !input.airDate
  )
    warnings.push("Daily-series air-date evidence is unavailable for this mapped file.");
  if (
    input.kind === "anime" &&
    usesToken(input.templates, "AbsoluteEpisode") &&
    input.absoluteEpisodes.some((value) => value == null)
  )
    warnings.push("Anime absolute-number evidence is incomplete for this mapped file.");
  return warnings;
}

/**
 * G8: the root a file lives in. Normally its representation root; after a completed root move whose
 * representation has not followed yet (a sibling plan pending or cancelled), the move's target.
 */
function effectiveRootPath(
  file: FileAssetsTable,
  representationRootPath: string,
  landedRootId: string | undefined,
  roots: Map<string, { path: string }>,
  realizedRootPath?: string
): string {
  // Current policy can change placement for future acquisitions. An ordinary rename
  // keeps a file in its recorded realized root when the bytes are still there.
  // Merged secondary slots may instead have a logical root with bytes in the primary.
  const sourceRootPath =
    realizedRootPath && isWithin(path.resolve(realizedRootPath), path.resolve(file.path))
      ? realizedRootPath
      : representationRootPath;
  const landed = landedRootId ? roots.get(landedRootId) : undefined;
  if (
    landed &&
    !isWithin(path.resolve(sourceRootPath), path.resolve(file.path)) &&
    isWithin(path.resolve(landed.path), path.resolve(file.path))
  )
    return landed.path;
  return sourceRootPath;
}

/** G8 root-move row checks: the profile slot must name the target, and roots must not nest. */
async function rootMoveWarnings(
  move: MoveTarget,
  bound: boolean,
  slotRootFolderId: string | null | undefined,
  sourceRootPath: string,
  slotKey?: string | null
): Promise<string[]> {
  if (!bound) return [ROOT_MOVE_WARNINGS.unbound];
  const warnings: string[] = [];
  if (move.override) {
    if (move.override.placement !== "merged" && slotKey !== move.override.slotKey)
      warnings.push(ROOT_MOVE_WARNINGS.otherOverrideSlot);
  } else if (slotRootFolderId !== move.id) warnings.push(ROOT_MOVE_WARNINGS.otherSlotRoot);
  if (await rootsNest(sourceRootPath, move.path)) warnings.push(ROOT_MOVE_WARNINGS.nested);
  return warnings;
}

export class RenamePreviewService {
  readonly #movies: MovieRepository;
  readonly #series: SeriesRepository;
  readonly #profiles: RepresentationProfileRepository;
  readonly #roots: RootFolderRepository;

  constructor(
    private readonly db: Db,
    private readonly runtime: Runtime
  ) {
    this.#movies = new MovieRepository(db);
    this.#series = new SeriesRepository(db);
    this.#profiles = new RepresentationProfileRepository(db);
    this.#roots = new RootFolderRepository(db);
  }

  async preview(
    resourceRef: string,
    organize = false,
    draft: NamingTemplateDraft = {}
  ): Promise<RenamePreviewResult | null> {
    const [kind, id, extra] = resourceRef.split(":");
    if (!id || extra !== undefined) return null;
    if (organize && kind !== "album") return null;
    if (kind === "movie") return this.#movie(resourceRef, id, draft);
    if (kind === "series") return this.#seriesPreview(resourceRef, id, draft);
    if (kind === "adult-scene" || kind === "adult-movie") return this.#adult(resourceRef, draft);
    if (kind === "album")
      return previewMusicRename(
        this.db,
        this.runtime,
        resourceRef,
        id,
        (rows, contexts) => finishRows(this.db, rows, contexts, false),
        organize
      );
    return null;
  }

  /**
   * G8: read-only preview of moving every file of a Movie or Series to another root folder with
   * the current naming templates. It never creates a plan, journal or directory.
   */
  async rootMovePreview(
    resourceRef: string,
    targetRootFolderId: string,
    action?: RootOverrideAction
  ): Promise<RootMovePreviewResult | null> {
    const domain = rootMoveDomain(resourceRef);
    if (!domain) return null;
    const target = await resolveRootMoveTarget(
      this.db,
      this.runtime.workbench.roots(),
      domain,
      targetRootFolderId
    );
    const id = resourceRef.slice(domain.length + 1);
    const override = action
      ? await reviewRootOverride(
          this.db,
          resourceRef,
          target,
          action,
          this.runtime.libraryRoots[domain]
        )
      : undefined;
    const move = { id: target.id, path: target.path, ...(override ? { override } : {}) };
    const preview =
      domain === "movie"
        ? await this.#movie(resourceRef, id, {}, move)
        : await this.#seriesPreview(resourceRef, id, {}, move);
    if (!preview) return null;
    if (
      override &&
      override.representationFileAssetIds.some(
        (id) => !preview.rows.filter(rootMoveRowSelected).some((row) => row.fileAssetId === id)
      )
    )
      throw new VideoRootPolicyRefusal("VIDEO_ROOT_FILE_SET_INCOMPLETE");
    return {
      ...preview,
      targetRoot: { id: target.id, label: target.label, path: target.path },
      transfer: await observeRootMoveTransfer(preview),
      ...(override
        ? {
            override: {
              ...override,
              fileAssetIds: preview.rows
                .filter((row) => rootMoveRowSelected(row) && row.status !== "unchanged")
                .map((row) => row.fileAssetId)
                .sort(),
            },
          }
        : {}),
    };
  }

  async #organizationRead<T>(
    resourceRef: string,
    read: (db: Db, scope: MusicOrganizationScope) => Promise<T>
  ) {
    const work = async (db: Db) => {
      const scope = await readMusicOrganizationScope(db, this.runtime, resourceRef);
      const result = await read(db, scope);
      if (
        (await readMusicOrganizationScope(db, this.runtime, resourceRef)).revision !==
        scope.revision
      )
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.music_organization_scope_changed_reload_3bfb77b300"),
          409
        );
      return result;
    };
    if (this.db.isTransaction) return work(this.db);
    const transaction = this.db.transaction();
    return (
      isPostgresDb(this.db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(work);
  }

  async #organizationRows(
    db: Db,
    scope: MusicOrganizationScope,
    resourceRef: string,
    ids: string[]
  ) {
    if (!ids.length)
      return { resourceRef, previewOnly: true as const, totalFiles: 0, rows: [], truncated: false };
    if (
      scope.resourceRef !== resourceRef ||
      ids.length > 250 ||
      new Set(ids).size !== ids.length ||
      ids.some((id) => !scope.ids.includes(id))
    )
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.music_organization_selection_changed_reload_4da5c47726"),
        409
      );
    const result = await previewMusicRename(
      db,
      this.runtime,
      resourceRef,
      resourceRef.slice(6),
      async (rows, contexts) => {
        const finished = await finishRows(db, rows, contexts, false);
        applyMusicOrganizationCollisions(scope, finished);
        return finished;
      },
      true,
      ids
    );
    if (!result || result.rows.length !== ids.length || result.truncated)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.complete_selected_music_organization_evidence_bc6261b11f"),
        409
      );
    return result;
  }

  /** Exact-selected proof is complete only after the whole-album bounded collision projection. */
  async organizationSelection(resourceRef: string, ids: string[]) {
    return this.withOrganizationSelection(resourceRef, ids, async (context) => ({
      ...context.preview,
      organizationRevision: context.scope.revision,
    }));
  }

  /** A batch borrows the complete collision witness only until the final scope recheck succeeds. */
  async withOrganizationSelection<T>(
    resourceRef: string,
    ids: string[],
    read: (context: MusicOrganizationReviewContext) => Promise<T>
  ) {
    if (!ids.length || ids.length > 250)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.select_music_files_to_organize_aeda41197a"),
        409
      );
    return this.#organizationRead(resourceRef, async (db, scope) =>
      read({
        db,
        scope,
        preview: await this.#organizationRows(db, scope, resourceRef, ids),
      })
    );
  }

  async organizationSelectedRows(context: MusicOrganizationReviewContext, ids: string[]) {
    if (
      context.db !== this.db ||
      ids.some((id) => !context.preview.rows.some((row) => row.fileAssetId === id))
    )
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.music_organization_review_scope_changed_31997e5782"),
        409
      );
    return {
      ...(await this.#organizationRows(this.db, context.scope, context.scope.resourceRef, ids)),
      organizationRevision: context.scope.revision,
    };
  }

  async organizationPage(raw: unknown) {
    const input = musicOrganizationPageQuerySchema.parse(raw);
    return this.#organizationRead(input.resourceRef, async (db, scope) => {
      if (input.expectedRevision && input.expectedRevision !== scope.revision)
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.music_organization_scope_changed_reload_3bfb77b300"),
          409
        );
      const cursor = input.after ? scope.ids.indexOf(input.after) : -1;
      if (input.after && cursor === -1)
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.music_organization_cursor_changed_reload_aa0ed0fc3e"),
          409
        );
      const offset = cursor + 1;
      const ids = scope.ids.slice(offset, offset + 250);
      const result = await this.#organizationRows(db, scope, input.resourceRef, ids);
      return musicOrganizationPageSchema.parse({
        ...result,
        totalFiles: scope.ids.length,
        page: {
          offset,
          revision: scope.revision,
          nextCursor: offset + ids.length < scope.ids.length ? ids.at(-1)! : null,
        },
        executionSupported: process.platform === "linux",
      });
    });
  }

  async #movie(
    resourceRef: string,
    id: string,
    draft: NamingTemplateDraft = {},
    move?: MoveTarget
  ): Promise<RenamePreviewResult | null> {
    const movie = await this.#movies.get(id);
    if (!movie) return null;
    const { engine, templates } = await namingConfiguration(this.db, draft);
    const placement = await placementMode(this.db);
    const profile = await this.#profiles.resolveForItem("movie", movie.representationProfileId);
    const roots = new Map((await this.#roots.list("movie")).map((root) => [root.id, root]));
    const aliases = await this.db
      .selectFrom("external_aliases")
      .select(["provider", "namespace", "value"])
      .where("identity_id", "=", id)
      .execute();
    const imdbId = aliases.find((alias) => alias.provider === "imdb")?.value ?? null;
    const tmdbId = aliases.find((alias) => alias.provider === "tmdb" && alias.namespace === "movie")?.value ?? null;

    const assets = movie.editions
      .flatMap((edition) => edition.files.map((file) => ({ edition, file })))
      .filter(({ file }) => file.missing_since === null);
    const unique = new Map<
      string,
      { file: FileAssetsTable; editions: Array<(typeof movie.editions)[number]> }
    >();
    for (const { edition, file } of assets) {
      const current = unique.get(file.id) ?? { file, editions: [] };
      if (!current.editions.some((candidate) => candidate.id === edition.id))
        current.editions.push(edition);
      unique.set(file.id, current);
    }
    const bindings = await representationPreviewBindings(this.db, "movie", id);
    const allFileIds = [...new Set([...unique.keys(), ...bindings.map(row => row.fileId)])];
    const missingIds = allFileIds.filter(fileId => !unique.has(fileId));
    const representationFiles = await previewPages(missingIds, ids => this.db.selectFrom("file_assets").selectAll().where("id", "in", ids).where("missing_since", "is", null).execute());
    if (representationFiles.length !== missingIds.length) throw new VideoRootPolicyRefusal("VIDEO_ROOT_FILE_SET_INCOMPLETE");
    for (const file of representationFiles) unique.set(file.id, { file, editions: [] });
    for (const row of bindings) {
      const edition = movie.editions.find(candidate => candidate.id === row.ownerId);
      if (!edition) throw new VideoRootPolicyRefusal("VIDEO_ROOT_FILE_SET_INCOMPLETE");
      const current = unique.get(row.fileId);
      if (current && !current.editions.some(candidate => candidate.id === edition.id)) current.editions.push(edition);
    }
    const bounded = [...unique.values()];
    const provenance = await provenanceByAsset(
      this.db,
      bounded.map(({ file }) => file)
    );
    const fileIds = bounded.map(({ file }) => file.id);
    const repRows =
      fileIds.length === 0
        ? []
        : await previewPages(fileIds, ids => this.db
            .selectFrom("movie_representation_files")
            .innerJoin(
              "movie_representations",
              "movie_representations.id",
              "movie_representation_files.representation_id"
            )
            .select([
              "movie_representation_files.file_asset_id as file_asset_id",
              "movie_representations.id as representation_id",
              "movie_representations.slot_key as slot_key",
              "movie_representations.root_folder_id as root_folder_id",
            ])
            .where("movie_representation_files.file_asset_id", "in", ids)
            .execute());

    const landedRoots = new Map(await previewPages(
      bounded.map(({ file }) => file), async files => [...await rootMoveLandingRoots(
      this.db,
      files
    )]));
    const rows: RenamePreviewRow[] = [];
    const contexts = new Map<string, FileContext>();
    for (const { editions, file } of bounded) {
      const warnings: string[] = [];
      if (editions.length !== 1)
        warnings.push(
          "This file is mapped to multiple Movie editions; review the edition mapping first."
        );
      const edition = editions[0]!;
      const reps = repRows.filter((row) => row.file_asset_id === file.id);
      const repKeys = new Set(reps.map((row) => row.slot_key));
      const rootIds = new Set(reps.map((row) => row.root_folder_id).filter(Boolean));
      if (repKeys.size > 1)
        warnings.push(
          "This file is attached to multiple representation slots; review the mapping first."
        );
      if (rootIds.size > 1)
        warnings.push(
          "This file has conflicting realized representation roots; review the mapping first."
        );
      const rep = reps[0];
      const slotKey = repKeys.size === 1 ? (rep?.slot_key ?? null) : null;
      const slot = slotKey ? profile?.slots.find((candidate) => candidate.key === slotKey) : null;
      const rootPolicy =
        profile && slot
          ? await resolveVideoSlot(this.db, { domain: "movie", id }, profile, slot.key)
          : null;
      const merged = Boolean(slotKey && placement === "merged");
      const rootId = rootIds.size === 1 ? ([...rootIds][0] ?? null) : null;
      const root = rootId ? roots.get(rootId) : undefined;
      if (rootId && !root)
        warnings.push("The realized representation root is no longer available.");
      if (!rep && profile && profile.slots.length > 1)
        warnings.push("This legacy file is not bound to a realized representation slot.");
      const rootPath = effectiveRootPath(
        file,
        (merged && rootPolicy
          ? rootPolicy.roots.placementRootFolderId
            ? roots.get(rootPolicy.roots.placementRootFolderId)?.path
            : undefined
          : root?.path) ?? this.runtime.libraryRoots.movie,
        landedRoots.get(file.id),
        roots,
        root?.path
      );
      if (move)
        warnings.push(
          ...(await rootMoveWarnings(
            move,
            Boolean(rep),
            rootPolicy?.slot.rootFolderId ?? slot?.rootFolderId,
            rootPath,
            slotKey
          ))
        );
      contexts.set(
        file.id,
        move && !warnings.includes(ROOT_MOVE_WARNINGS.otherOverrideSlot)
          ? { file, rootPath, targetRootPath: move.path }
          : { file, rootPath }
      );
      const proof = provenance.get(file.id);
      const releaseGroup = proof?.releaseGroup ?? null;
      const representation = slotKey ? slot?.label || slotKey : null;
      const effectiveTemplates = [
        templates.movieFolder,
        merged && representation ? templates.movieFileMerged : templates.movieFile,
      ];
      warnings.push(
        ...movieEvidenceWarnings({
          templates: effectiveTemplates,
          file,
          releaseGroup,
          imdbId,
          tmdbId,
        })
      );

      let proposedPath: string | null = null;
      if (
        !warnings.some(
          (warning) =>
            warning.includes("conflicting") ||
            warning.includes("multiple representation") ||
            warning.includes("multiple Movie editions") ||
            warning.includes("root is no longer available")
        )
      ) {
        const named = engine.movie({
          title: movie.title,
          year: movie.year,
          ...(edition.name ? { edition: edition.name } : {}),
          ...(representation ? { representation, merged } : {}),
          quality: file.import_quality ?? "Unknown",
          releaseGroup,
          imdbId,
          tmdbId,
          extension: path.extname(file.path),
          mediaInfo: namingMediaInfo(file.media_info),
          sourceName: path.basename(file.path),
        });
        proposedPath = warnings.includes(ROOT_MOVE_WARNINGS.otherOverrideSlot)
          ? file.path
          : named.fullPath(move?.path ?? rootPath);
      }
      rows.push({
        fileAssetId: file.id,
        currentPath: file.path,
        proposedPath,
        status: "ready",
        representation,
        quality: file.import_quality,
        releaseGroup,
        warnings,
        companions: [],
        companionsTruncated: false,
      });
    }

    return {
      resourceRef,
      previewOnly: true,
      totalFiles: allFileIds.length,
      rows: await finishRows(this.db, rows, contexts),
      truncated: allFileIds.length > bounded.length,
    };
  }

  async #adult(
    resourceRef: string,
    draft: NamingTemplateDraft = {}
  ): Promise<RenamePreviewResult | null> {
    const ref = parseAdultItemRef(resourceRef);
    if (!ref || adultItemRef(ref.kind, ref.identityId) !== resourceRef) return null;
    const item = await new AdultRepository(this.db).item(ref.identityId).catch(() => null);
    if (!item || item.kind !== ref.kind) return null;
    const file = item.fileAssetId
      ? await this.db
          .selectFrom("file_assets")
          .selectAll()
          .where("id", "=", item.fileAssetId)
          .executeTakeFirst()
      : undefined;
    if (!file || file.missing_since !== null)
      return { resourceRef, previewOnly: true, totalFiles: 0, rows: [], truncated: false };
    let rootPath: string | null = null;
    try {
      rootPath = adultRenameRoot(this.runtime).path;
    } catch {
      rootPath = null;
    }
    const proof = (await provenanceByAsset(this.db, [file])).get(file.id);
    const releaseGroup = proof?.releaseGroup ?? null;
    const row: RenamePreviewRow = {
      fileAssetId: file.id,
      currentPath: file.path,
      proposedPath: null,
      status: "needs_review",
      representation: null,
      quality: file.import_quality,
      releaseGroup,
      warnings: [],
      companions: [],
      companionsTruncated: false,
    };
    if (!rootPath) {
      row.warnings.push("The adult library root is unavailable.");
      return { resourceRef, previewOnly: true, totalFiles: 1, rows: [row], truncated: false };
    }
    const { engine, templates } = await namingConfiguration(this.db, draft);
    const studio = item.studio?.name ?? null;
    const performers = item.performers.map((performer) => performer.asName ?? performer.name);
    row.warnings.push(
      ...adultEvidenceWarnings({
        templates: [
          templates.adultFolder,
          item.kind === "movie" ? templates.adultMovieFile : templates.adultSceneFile,
        ],
        file,
        releaseGroup,
        releaseDate: item.releaseDate,
        studio,
        performers,
      })
    );
    if (row.warnings.length === 0) {
      // The same engine call and field mapping the importer uses (network included: neither
      // passes one). It is not exact importer parity: quality and release group come from the
      // stored import provenance instead of re-parsing release names, and a missing
      // Studio/Date/Performers blocks the plan above instead of falling back to the importer's
      // "Unknown Studio" folder or empty tokens, so a rename never guesses where a file belongs.
      const named = engine.adult({
        kind: item.kind,
        title: item.title,
        studio,
        date: item.releaseDate,
        performers,
        code: item.code,
        quality:
          file.import_quality && file.import_quality !== "Unknown" ? file.import_quality : null,
        releaseGroup,
        extension: path.extname(file.path),
      });
      row.proposedPath = named.fullPath(rootPath);
    }
    const contexts = new Map<string, FileContext>([[file.id, { file, rootPath }]]);
    return {
      resourceRef,
      previewOnly: true,
      totalFiles: 1,
      rows: await finishRows(this.db, [row], contexts),
      truncated: false,
    };
  }

  async #seriesPreview(
    resourceRef: string,
    id: string,
    draft: NamingTemplateDraft = {},
    move?: MoveTarget
  ): Promise<RenamePreviewResult | null> {
    const series = await this.#series.get(id);
    if (!series) return null;
    let order: Awaited<ReturnType<typeof readSeriesEpisodeOrderNumbers>> | null = null;
    try { order = await readSeriesEpisodeOrderNumbers(this.db, id); }
    catch (error) { if (!(error instanceof EpisodeOrderNeedsReviewError)) throw error; }
    const options = await getSeriesOptions(this.db, id);
    const { engine, templates } = await namingConfiguration(this.db, draft);
    const placement = await placementMode(this.db);
    const profile = await this.#profiles.resolveForItem("series", series.representationProfileId);
    const roots = new Map((await this.#roots.list("series")).map((root) => [root.id, root]));

    const byFile = new Map<
      string,
      {
        file: FileAssetsTable;
        episodes: Array<(typeof series.seasons)[number]["episodes"][number]>;
      }
    >();
    for (const season of series.seasons) {
      for (const episode of season.episodes) {
        for (const file of episode.files) {
          if (file.missing_since !== null) continue;
          const item = byFile.get(file.id) ?? { file, episodes: [] };
          if (!item.episodes.some((candidate) => candidate.identityId === episode.identityId))
            item.episodes.push(episode);
          byFile.set(file.id, item);
        }
      }
    }
    const bindings = await representationPreviewBindings(this.db, "series", id);
    const allFileIds = [...new Set([...byFile.keys(), ...bindings.map(row => row.fileId)])];
    const missingIds = allFileIds.filter(fileId => !byFile.has(fileId));
    const representationFiles = await previewPages(missingIds, ids => this.db.selectFrom("file_assets").selectAll().where("id", "in", ids).where("missing_since", "is", null).execute());
    if (representationFiles.length !== missingIds.length) throw new VideoRootPolicyRefusal("VIDEO_ROOT_FILE_SET_INCOMPLETE");
    for (const file of representationFiles) byFile.set(file.id, { file, episodes: [] });
    const episodeById = new Map(series.seasons.flatMap(season => season.episodes).map(episode => [episode.identityId, episode]));
    for (const row of bindings) {
      const episode = episodeById.get(row.ownerId);
      if (!episode) throw new VideoRootPolicyRefusal("VIDEO_ROOT_FILE_SET_INCOMPLETE");
      const current = byFile.get(row.fileId);
      if (current && !current.episodes.some(candidate => candidate.identityId === episode.identityId)) current.episodes.push(episode);
    }
    const bounded = [...byFile.values()];
    const provenance = await provenanceByAsset(
      this.db,
      bounded.map(({ file }) => file)
    );
    const fileIds = bounded.map(({ file }) => file.id);
    const repRows =
      fileIds.length === 0
        ? []
        : await previewPages(fileIds, ids => this.db
            .selectFrom("episode_representation_files")
            .innerJoin(
              "episode_representations",
              "episode_representations.id",
              "episode_representation_files.representation_id"
            )
            .select([
              "episode_representation_files.file_asset_id as file_asset_id",
              "episode_representations.episode_identity_id as episode_identity_id",
              "episode_representations.slot_key as slot_key",
              "episode_representations.root_folder_id as root_folder_id",
            ])
            .where("episode_representation_files.file_asset_id", "in", ids)
            .execute());

    const landedRoots = new Map(await previewPages(
      bounded.map(({ file }) => file), async files => [...await rootMoveLandingRoots(
      this.db,
      files
    )]));
    const rows: RenamePreviewRow[] = [];
    const contexts = new Map<string, FileContext>();
    for (const { file, episodes } of bounded) {
      const warnings: string[] = [];
      let numbering: ReturnType<typeof episodeOrderNaming> | null = null;
      try { if (order) numbering = episodeOrderNaming(episodes, order); }
      catch (error) { if (!(error instanceof EpisodeOrderNeedsReviewError)) throw error; }
      if (!numbering) warnings.push("The selected provider episode order requires renewed review.");
      const seasons = new Set(episodes.map((episode) => order?.kind === "dvd" ? order.members.get(episode.identityId)?.season : episode.seasonNumber));
      if (seasons.size !== 1)
        warnings.push(
          "A single mapped file spans multiple seasons; automatic rename needs review."
        );
      const reps = repRows.filter((row) => row.file_asset_id === file.id);
      const repKeys = new Set(reps.map((row) => row.slot_key));
      const rootIds = new Set(reps.map((row) => row.root_folder_id).filter(Boolean));
      if (repKeys.size > 1)
        warnings.push(
          "Mapped episodes disagree about the representation slot; review the mapping first."
        );
      if (rootIds.size > 1)
        warnings.push(
          "Mapped episodes disagree about the representation root; review the mapping first."
        );
      const repSlotKey = repKeys.size === 1 ? (reps[0]?.slot_key ?? null) : null;
      const rootPolicy =
        profile && repSlotKey
          ? await resolveVideoSlot(this.db, { domain: "series", id }, profile, repSlotKey)
          : null;
      const merged = Boolean(repSlotKey && placement === "merged");
      const rootId = rootIds.size === 1 ? ([...rootIds][0] ?? null) : null;
      const root = rootId ? roots.get(rootId) : undefined;
      if (rootId && !root)
        warnings.push("The realized representation root is no longer available.");
      if (!reps.length && profile && profile.slots.length > 1)
        warnings.push("This legacy file is not bound to a realized representation slot.");
      const rootPath = effectiveRootPath(
        file,
        (merged && rootPolicy
          ? rootPolicy.roots.placementRootFolderId
            ? roots.get(rootPolicy.roots.placementRootFolderId)?.path
            : undefined
          : root?.path) ?? this.runtime.libraryRoots.series,
        landedRoots.get(file.id),
        roots,
        root?.path
      );
      if (move)
        warnings.push(
          ...(await rootMoveWarnings(
            move,
            reps.length > 0,
            repSlotKey
              ? (rootPolicy?.slot.rootFolderId ??
                  profile?.slots.find((candidate) => candidate.key === repSlotKey)?.rootFolderId)
              : undefined,
            rootPath,
            repSlotKey
          ))
        );
      contexts.set(
        file.id,
        move && !warnings.includes(ROOT_MOVE_WARNINGS.otherOverrideSlot)
          ? { file, rootPath, targetRootPath: move.path }
          : { file, rootPath }
      );
      const proof = provenance.get(file.id);
      const releaseGroup = proof?.releaseGroup ?? null;
      const kind = numbering?.namingMode ?? options.seriesType ?? "standard";
      if (!options.editable || !options.seriesType)
        warnings.push(
          "Stored Series type is not reviewable; repair Series options before renaming."
        );
      const airDates = [...new Set(episodes.map((episode) => episode.airDate).filter(Boolean))];
      if (kind === "daily" && airDates.length > 1)
        warnings.push("Mapped daily episodes disagree about their air date.");
      const airDate = airDates[0] ?? null;
      const absoluteEpisodes = numbering?.absoluteEpisodes ?? episodes.map((episode) => episode.absoluteNumber);
      const baseTemplate =
        kind === "anime"
          ? templates.animeEpisodeFile
          : kind === "daily"
            ? templates.dailyEpisodeFile
            : templates.episodeFile;
      const effectiveTemplates = [templates.seriesFolder, templates.seasonFolder, baseTemplate];
      warnings.push(
        ...episodeEvidenceWarnings({
          templates: effectiveTemplates,
          file,
          releaseGroup,
          kind,
          airDate,
          absoluteEpisodes,
        })
      );

      let proposedPath: string | null = null;
      if (
        numbering &&
        seasons.size === 1 &&
        !warnings.some(
          (warning) =>
            warning.includes("disagree about the representation") ||
            warning.includes("root is no longer") ||
            warning.includes("Series type is not reviewable")
        )
      ) {
        const season = numbering.season;
        const named = engine.episode({
          seriesTitle: series.title,
          seriesYear: series.year,
          season,
          episodes: numbering.episodes,
          episodeTitles: episodes.map((episode) => episode.title ?? ""),
          ...(kind === "anime"
            ? {
                absoluteEpisodes: absoluteEpisodes.filter(
                  (value): value is number => value != null
                ),
              }
            : {}),
          ...(kind === "daily" ? { airDate } : {}),
          kind,
          ...(repSlotKey ? { representation: repSlotKey, merged } : {}),
          quality: file.import_quality ?? "Unknown",
          releaseGroup,
          extension: path.extname(file.path),
          ...(options.seasonFolder === false ? { seasonFolder: false } : {}),
          mediaInfo: namingMediaInfo(file.media_info),
          sourceName: path.basename(file.path),
        });
        proposedPath = warnings.includes(ROOT_MOVE_WARNINGS.otherOverrideSlot)
          ? file.path
          : named.fullPath(move?.path ?? rootPath);
      }
      rows.push({
        fileAssetId: file.id,
        currentPath: file.path,
        proposedPath,
        status: "ready",
        representation: repSlotKey,
        quality: file.import_quality,
        releaseGroup,
        warnings,
        companions: [],
        companionsTruncated: false,
      });
    }

    return {
      resourceRef,
      previewOnly: true,
      totalFiles: allFileIds.length,
      rows: await finishRows(this.db, rows, contexts),
      truncated: allFileIds.length > bounded.length,
    };
  }
}
