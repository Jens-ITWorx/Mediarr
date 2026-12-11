import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { VideoRootPolicyRefusal } from "./videoRootPolicyError.js";
import { readVideoRootOverrides, readSeriesEpisodeOrderNumbers } from "@mediarr/domain";
import path from "node:path";
import { z } from "zod";
import { caseFoldKey } from "@mediarr/naming";
import type { Db, FileAssetsTable } from "@mediarr/database";
import {
  AppError,
  ErrorCode,
  musicRenditionOrganizationTargetSchema,
  type MusicRenditionOrganizationTarget,
} from "@mediarr/contracts";
import {
  captureTargetContainment,
  isCopiedMove,
  containPath,
  planImport,
  sourceContentSnapshot,
  statIdentity,
  verifyTargetContainment,
  parseMusicRenditionRenameBindings,
  parseMusicRenditionRenameEvidence,
  caseFoldSibling,
  type ImportPlan,
  type RegisteredRoot,
  type TargetContainmentEvidence,
} from "@mediarr/storage";
import type { Runtime } from "./runtime.js";
import {
  RenamePreviewService,
  type RenamePreviewRow,
  type MusicOrganizationReviewContext,
} from "./renamePreview.js";
import {
  musicRenameOwnershipBindings,
  readMusicRenameBindings,
  readMusicRenameFile,
  readMusicRenditionRenameBindings,
  assertMusicRenameDirectory,
  verifyMusicRenditionRenameSource,
  assertMusicRenditionOrganizationWritable,
} from "./musicRename.js";
import {
  RENAME_OTHER_DOMAIN_FILE_TABLES,
  adultRenameOwnershipBindings,
  isAdultRenameRef,
  readAdultRenameBindings,
} from "./adultRename.js";
import { ADULT_ROOT_ID } from "./adultScope.js";
import {
  isPeriodicalArchiveRef,
  readPeriodicalArchiveBindings,
  periodicalArchiveOwnershipBindings,
  reviewPeriodicalArchive,
  type PeriodicalArchiveEvidence,
  type PeriodicalArchivePolicyEvidence,
} from "./periodicalArchive.js";
import {
  assertRootMoveExecutionSupported,
  assertRootMoveFilesystemsSupported,
  rootMoveDomain,
  rootMoveRegisteredRoots,
  type RootMoveEvidence,
  type RootMoveTarget,
  type RootOverrideAction,
} from "./rootMove.js";

export interface RenameFileEvidence {
  sourcePath: string;
  targetPath: string;
  sha256: string;
  deviceId: string;
  inode: string;
  sizeBytes: number;
  sourceContainment: TargetContainmentEvidence;
  targetContainment: TargetContainmentEvidence;
  artifactIds: string[];
}

export interface RenameEvidence {
  version: 1;
  resourceRef: string;
  fileAsset: FileAssetsTable;
  row: RenamePreviewRow;
  bindings: string;
  files: RenameFileEvidence[];
  plan: ImportPlan;
  token: string;
  /** G8: present only for an item-level root-folder move; a plain rename never carries it. */
  rootMove?: RootMoveEvidence;
  periodicalArchive?: PeriodicalArchiveEvidence;
}

export function renameConflict(message: ConstructorParameters<typeof AppError>[1]): never {
  if (typeof message === "string" && /^VIDEO_ROOT_[A-Z_]+$/.test(message))
    throw new VideoRootPolicyRefusal(message);
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}

// Completed physical moves reconcile ownership, not a now-obsolete naming policy or title.
const ownershipBindingsSchema = z.object({
  movies: z.array(z.object({ id: z.string(), movie_identity_id: z.string() })),
  episodes: z.array(z.object({ identity_id: z.string(), series_identity_id: z.string() })),
  movieRepresentations: z.array(
    z.object({ id: z.string(), edition_id: z.string(), movie_identity_id: z.string() })
  ),
  episodeRepresentations: z.array(
    z.object({ id: z.string(), episode_identity_id: z.string(), series_identity_id: z.string() })
  ),
  artifacts: z.array(
    z.object({
      id: z.string(),
      media_file_asset_id: z.string(),
      path: z.string().nullable(),
      kind: z.string(),
      superseded_at: z.string().nullable(),
    })
  ),
});

export function renameOwnershipBindings(bindings: string): string {
  const parsed = JSON.parse(bindings);
  if (parsed?.kind === "periodical-archive") return periodicalArchiveOwnershipBindings(bindings);
  if (parsed?.kind === "music") return musicRenameOwnershipBindings(bindings);
  if (parsed?.kind === "adult") return adultRenameOwnershipBindings(bindings);
  if (parsed?.kind === "music-rendition") {
    const proof = parseMusicRenditionRenameBindings(bindings);
    return JSON.stringify({
      kind: proof.kind,
      version: proof.version,
      ownership: proof.ownership,
      receiptChain: proof.receiptChain,
    });
  }
  return JSON.stringify(ownershipBindingsSchema.parse(parsed));
}

export async function assertRenameTorrentOwnership(
  db: Db,
  files: readonly Pick<RenameFileEvidence, "sourcePath" | "deviceId" | "inode">[]
): Promise<void> {
  const active = await db
    .selectFrom("torrent_content")
    .leftJoin("physical_files", "physical_files.id", "torrent_content.physical_file_id")
    .select(["torrent_content.abs_path", "physical_files.device_id", "physical_files.inode"])
    .where("torrent_content.missing", "=", 0)
    .limit(2501)
    .execute();
  if (active.length > 2500)
    renameConflict(
      applicationMessage("apiMessage.complete_torrent_ownership_exceeds_the_4e491a41e2")
    );
  const key = (value: string) => caseFoldKey(path.posix.normalize(value.replace(/\\/g, "/")));
  const paths = new Set(files.map((file) => key(file.sourcePath)));
  const objects = new Set(files.map((file) => `${file.deviceId}:${file.inode}`));
  if (
    active.some(
      (row) =>
        paths.has(key(row.abs_path)) ||
        (row.device_id !== null &&
          row.inode !== null &&
          objects.has(`${row.device_id}:${row.inode}`))
    )
  )
    renameConflict(applicationMessage("apiMessage.an_active_torrent_still_owns_351c07411c"));
}

/** Include every canonical mapping, not only the aggregate currently displayed in the UI. */
export async function renameBindings(
  db: Db,
  fileId: string,
  resourceRef: string,
  runtime?: Partial<Pick<Runtime, "workbench">>,
  excludeMusicPlanId?: string,
  organize = false
): Promise<string> {
  if (isPeriodicalArchiveRef(resourceRef))
    return readPeriodicalArchiveBindings(db, fileId, resourceRef);
  if (resourceRef.startsWith("album:")) {
    const roots =
      runtime?.workbench
        ?.roots()
        .filter(
          (root) =>
            root.id === "library:music" && root.kind === "library" && root.domain === "music"
        ) ?? [];
    if (roots.length !== 1)
      renameConflict(applicationMessage("apiMessage.the_music_library_root_must_39eaee5070"));
    return readMusicRenameBindings(
      db,
      fileId,
      resourceRef.slice(6),
      roots[0]!,
      excludeMusicPlanId,
      organize
    );
  }
  if (isAdultRenameRef(resourceRef))
    return readAdultRenameBindings(db, fileId, resourceRef, runtime);
  const movies = await db
    .selectFrom("movie_edition_files")
    .innerJoin("movie_editions", "movie_editions.id", "movie_edition_files.edition_id")
    .selectAll("movie_editions")
    .where("movie_edition_files.file_asset_id", "=", fileId)
    .orderBy("movie_editions.id")
    .execute();
  const episodes = await db
    .selectFrom("episode_file_mappings")
    .innerJoin("episodes", "episodes.identity_id", "episode_file_mappings.episode_identity_id")
    .selectAll("episodes")
    .where("episode_file_mappings.file_asset_id", "=", fileId)
    .orderBy("episodes.identity_id")
    .execute();
  const movieRepresentations = await db
    .selectFrom("movie_representation_files")
    .innerJoin(
      "movie_representations",
      "movie_representations.id",
      "movie_representation_files.representation_id"
    )
    .innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id")
    .selectAll("movie_representations")
    .select("movie_editions.movie_identity_id")
    .where("movie_representation_files.file_asset_id", "=", fileId)
    .orderBy("movie_representations.id")
    .execute();
  const episodeRepresentations = await db
    .selectFrom("episode_representation_files")
    .innerJoin(
      "episode_representations",
      "episode_representations.id",
      "episode_representation_files.representation_id"
    )
    .innerJoin("episodes", "episodes.identity_id", "episode_representations.episode_identity_id")
    .selectAll("episode_representations")
    .select("episodes.series_identity_id")
    .where("episode_representation_files.file_asset_id", "=", fileId)
    .orderBy("episode_representations.id")
    .execute();
  const refs = new Set([
    ...movies.map((r) => `movie:${r.movie_identity_id}`),
    ...movieRepresentations.map((r) => `movie:${r.movie_identity_id}`),
    ...episodes.map((r) => `series:${r.series_identity_id}`),
    ...episodeRepresentations.map((r) => `series:${r.series_identity_id}`),
  ]);
  if (refs.size !== 1 || !refs.has(resourceRef))
    renameConflict(applicationMessage("apiMessage.the_file_has_missing_or_65f7820421"));
  for (const table of RENAME_OTHER_DOMAIN_FILE_TABLES) {
    if (
      await db
        .selectFrom(table)
        .select("file_asset_id")
        .where("file_asset_id", "=", fileId)
        .limit(1)
        .executeTakeFirst()
    )
      renameConflict(applicationMessage("apiMessage.another_media_domain_owns_this_d793295a47"));
  }
  const [domain, identityId] = resourceRef.split(":");
  const parent =
    domain === "movie"
      ? await db
          .selectFrom("movies")
          .selectAll()
          .where("identity_id", "=", identityId!)
          .executeTakeFirst()
      : await db
          .selectFrom("series")
          .selectAll()
          .where("identity_id", "=", identityId!)
          .executeTakeFirst();
  const rootIds = [
    ...new Set(
      [...movieRepresentations, ...episodeRepresentations]
        .map((row) => row.root_folder_id)
        .filter((id): id is string => id !== null)
    ),
  ];
  const roots = rootIds.length
    ? await db
        .selectFrom("root_folders")
        .selectAll()
        .where("id", "in", rootIds)
        .orderBy("id")
        .execute()
    : [];
  const profileQuery = db
    .selectFrom("representation_profiles")
    .selectAll()
    .where("domain", "=", domain!);
  const profiles = await (
    parent?.representation_profile_id
      ? profileQuery.where("id", "=", parent.representation_profile_id)
      : profileQuery.where("is_default", "=", 1)
  )
    .orderBy("id")
    .execute();
  const naming = await db
    .selectFrom("app_settings")
    .select(["key", "value"])
    .where((eb) =>
      eb.or([eb("key", "like", "naming.%"), eb("key", "=", "representation.placement")])
    )
    .orderBy("key")
    .execute();
  const artifacts = await db
    .selectFrom("subtitle_artifacts")
    .selectAll()
    .where("media_file_asset_id", "=", fileId)
    .orderBy("id")
    .execute();
  const rootOverrides = await readVideoRootOverrides(db, {
    domain: domain === "movie" ? "movie" : "series",
    id: identityId!,
  });
  const order = domain === "series" ? await readSeriesEpisodeOrderNumbers(db, identityId!) : null;
  // Preserve historical default-air bindings byte-for-byte; an explicit choice has its own fence.
  const episodeOrder = order && order.revision !== "aired-default"
    ? { kind: order.kind, revision: order.revision, members: [...order.members].filter(([id]) => episodes.some((episode) => episode.identity_id === id) || episodeRepresentations.some((rep) => rep.episode_identity_id === id)).sort(([a], [b]) => a.localeCompare(b)) }
    : null;
  return JSON.stringify({
    movies,
    episodes,
    movieRepresentations,
    episodeRepresentations,
    parent,
    roots,
    profiles,
    naming,
    artifacts,
    ...(rootOverrides.length ? { rootOverrides } : {}),
    ...(episodeOrder ? { episodeOrder } : {}),
  });
}

export class RenditionAlreadyOrganized extends AppError {
  constructor() {
    super(ErrorCode.CONFLICT, "The rendition is already organized.", 409);
  }
}

/** A byte-complete, read-only review. It does not create a plan, journal, directory or probe file. */
export class RenameEvidenceService {
  constructor(
    private readonly db: Db,
    private readonly runtime: Pick<Runtime, "libraryRoots"> & Partial<Pick<Runtime, "workbench">>,
    private readonly roots: () => RegisteredRoot[]
  ) {}
  async reviewPeriodicalArchive(
    resourceRef: string,
    fileAssetId: string,
    targetRootFolderId: string,
    policy?: PeriodicalArchivePolicyEvidence,
    signal?: AbortSignal
  ): Promise<RenameEvidence> {
    return reviewPeriodicalArchive(
      this.db,
      this.roots(),
      resourceRef,
      fileAssetId,
      targetRootFolderId,
      assertRenameTorrentOwnership,
      policy,
      signal
    );
  }

  /**
   * G8: review moving one file (with its companions) to another root folder of the same domain.
   * The same byte, identity, ownership, torrent and containment proof as a rename, plus target
   * root containment, cross-device detection and target free space.
   */
  async reviewRootMove(
    resourceRef: string,
    fileAssetId: string,
    targetRootFolderId: string,
    override?: RootOverrideAction
  ): Promise<RenameEvidence> {
    if (!rootMoveDomain(resourceRef))
      renameConflict(applicationMessage("apiMessage.root_moves_apply_only_to_f710333fbf"));
    return this.#review(resourceRef, fileAssetId, false, undefined, targetRootFolderId, override);
  }

  async reviewRendition(rawTarget: MusicRenditionOrganizationTarget): Promise<RenameEvidence> {
    if (this.db.isTransaction)
      renameConflict(
        applicationMessage("apiMessage.rendition_byte_review_must_precede_34e0f37722")
      );
    if (!this.runtime.workbench)
      renameConflict(
        applicationMessage("apiMessage.music_organization_policy_is_unavailable_38b50259be")
      );
    assertMusicRenditionOrganizationWritable({ workbench: this.runtime.workbench });
    const target = musicRenditionOrganizationTargetSchema.parse(rawTarget);
    const bindings = await readMusicRenditionRenameBindings(this.db, target);
    const binding = parseMusicRenditionRenameBindings(bindings);
    const fileAsset = await readMusicRenameFile(this.db, target.fileAssetId);
    const proposedPath = path.resolve(binding.root.path, binding.organization!.relativePath);
    const unchanged = proposedPath === path.resolve(fileAsset.path);
    if (!unchanged && caseFoldKey(proposedPath) === caseFoldKey(fileAsset.path))
      renameConflict(
        applicationMessage("apiMessage.case_only_organization_requires_review_e38c02a137")
      );
    const { excludedPaths, ...rootFields } = binding.root;
    const root: RegisteredRoot = { ...rootFields, ...(excludedPaths ? { excludedPaths } : {}) };
    await containPath(fileAsset.path, [root]);
    await containPath(proposedPath, [root]);
    await assertMusicRenameDirectory(fileAsset.path);
    if (!unchanged && (await caseFoldSibling(proposedPath)))
      renameConflict(
        applicationMessage("apiMessage.the_organization_destination_is_occupied_0e8e772717")
      );
    const occupied = await this.db
      .selectFrom("file_assets")
      .select("id")
      .where("path", "=", proposedPath)
      .limit(1)
      .executeTakeFirst();
    if (occupied && (!unchanged || occupied.id !== fileAsset.id))
      renameConflict(
        applicationMessage("apiMessage.another_fileasset_owns_the_organization_27d6f32a1c")
      );
    const snapshot = await verifyMusicRenditionRenameSource(this.db, target, fileAsset.path);
    const identity = await statIdentity(fileAsset.path);
    if (
      snapshot.identity.linkCount !== 1 ||
      identity.linkCount !== 1 ||
      identity.deviceId !== fileAsset.device_id ||
      identity.inode !== fileAsset.inode ||
      identity.sizeBytes !== fileAsset.size_bytes ||
      identity.mtime !== fileAsset.mtime ||
      identity.deviceId !== snapshot.identity.deviceId ||
      identity.inode !== snapshot.identity.inode ||
      identity.sizeBytes !== snapshot.identity.sizeBytes
    )
      renameConflict(applicationMessage("apiMessage.rendition_source_identity_changed_8ff752905c"));
    if (unchanged) {
      if (
        (await readMusicRenditionRenameBindings(this.db, target)) !== bindings ||
        JSON.stringify(await readMusicRenameFile(this.db, target.fileAssetId)) !==
          JSON.stringify(fileAsset)
      )
        renameConflict(
          applicationMessage("apiMessage.rendition_organization_changed_during_review_31e96247ac")
        );
      throw new RenditionAlreadyOrganized();
    }
    const files: RenameFileEvidence[] = [
      {
        sourcePath: fileAsset.path,
        targetPath: proposedPath,
        deviceId: identity.deviceId,
        inode: identity.inode,
        sizeBytes: identity.sizeBytes,
        sha256: snapshot.sha256,
        sourceContainment: await captureTargetContainment(root.path, fileAsset.path),
        targetContainment: await captureTargetContainment(root.path, proposedPath),
        artifactIds: [],
      },
    ];
    await assertRenameTorrentOwnership(this.db, files);
    const plan = await planImport({
      files: [
        {
          sourcePath: fileAsset.path,
          targetPath: proposedPath,
          sourceContentSha256: snapshot.sha256,
          role: "media",
        },
      ],
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
      preserveSource: false,
      probeCapabilities: false,
    });
    if (
      plan.collisions.length ||
      plan.files.length !== 1 ||
      (plan.files[0]!.crossDevice || isCopiedMove(plan.files[0]!)) ||
      plan.files[0]!.strategy !== "move"
    )
      renameConflict(
        applicationMessage("apiMessage.organization_requires_an_unoccupied_same_794f8a7cf2")
      );
    for (const containment of [files[0]!.sourceContainment, files[0]!.targetContainment])
      if (!(await verifyTargetContainment(containment)))
        renameConflict(applicationMessage("apiMessage.rendition_containment_changed_35a653debf"));
    if (
      (await readMusicRenditionRenameBindings(this.db, target)) !== bindings ||
      JSON.stringify(await readMusicRenameFile(this.db, target.fileAssetId)) !==
        JSON.stringify(fileAsset)
    )
      renameConflict(
        applicationMessage("apiMessage.rendition_organization_changed_during_review_31e96247ac")
      );
    const row: RenamePreviewRow = {
      fileAssetId: fileAsset.id,
      currentPath: fileAsset.path,
      proposedPath,
      status: "ready",
      representation: target.representationId,
      quality: null,
      releaseGroup: null,
      warnings: [],
      companions: [],
      companionsTruncated: false,
    };
    const cancelled = await this.db
      .selectFrom("rename_operations")
      .select("plan_id")
      .where("file_asset_id", "=", target.fileAssetId)
      .where("status", "=", "cancelled")
      .orderBy("updated_at", "desc")
      .orderBy("plan_id")
      .limit(1)
      .executeTakeFirst();
    const resourceRef = `album:${target.albumIdentityId}`;
    const token = createHash("sha256")
      .update(
        JSON.stringify({
          version: 2,
          resourceRef,
          fileAsset,
          row,
          bindings,
          files,
          afterCancellation: cancelled?.plan_id ?? null,
        })
      )
      .digest("hex");
    plan.id = `rename-${token}`;
    plan.correlationId = plan.id;
    plan.captureTargetIdentity = true;
    plan.files[0]!.sourceLinkCount = 1;
    return parseMusicRenditionRenameEvidence(
      JSON.stringify({ version: 1, resourceRef, fileAsset, row, bindings, files, plan, token })
    );
  }

  async review(
    resourceRef: string,
    fileAssetId: string,
    organize = false,
    organizationContext?: MusicOrganizationReviewContext
  ): Promise<RenameEvidence> {
    return this.#review(resourceRef, fileAssetId, organize, organizationContext);
  }

  async #review(
    resourceRef: string,
    fileAssetId: string,
    organize: boolean,
    organizationContext: MusicOrganizationReviewContext | undefined,
    moveTargetId?: string,
    override?: RootOverrideAction
  ): Promise<RenameEvidence> {
    if (
      organizationContext &&
      (!organize ||
        organizationContext.db !== this.db ||
        organizationContext.scope.resourceRef !== resourceRef)
    )
      renameConflict(
        applicationMessage("apiMessage.music_organization_review_scope_changed_5d514f4111")
      );
    const previewService = new RenamePreviewService(this.db, this.runtime as Runtime);
    const movePreview =
      moveTargetId !== undefined
        ? await previewService.rootMovePreview(resourceRef, moveTargetId, override)
        : undefined;
    const moveTarget: Pick<RootMoveTarget, "id" | "label" | "path"> | undefined =
      movePreview?.targetRoot;
    const preview =
      moveTargetId !== undefined
        ? movePreview
        : organizationContext
          ? organizationContext.preview
          : organize && resourceRef.startsWith("album:")
            ? await previewService.organizationSelection(resourceRef, [fileAssetId])
            : await previewService.preview(resourceRef, organize);
    const row = preview?.rows.find((candidate) => candidate.fileAssetId === fileAssetId);
    if (
      !preview ||
      preview.truncated ||
      !row ||
      row.status !== "ready" ||
      !row.proposedPath ||
      row.companionsTruncated
    )
      renameConflict(applicationMessage("apiMessage.a_complete_ready_rename_preview_70ebb10f2b"));
    const music = resourceRef.startsWith("album:");
    const adult = isAdultRenameRef(resourceRef);
    if (
      music &&
      (row.companions.length ||
        (!organize &&
          path.resolve(path.dirname(row.currentPath)) !==
            path.resolve(path.dirname(row.proposedPath!))) ||
        (row.currentPath !== row.proposedPath &&
          caseFoldKey(row.currentPath) === caseFoldKey(row.proposedPath!)))
    )
      renameConflict(
        applicationMessage("apiMessage.music_filename_correction_requires_a_5b9aa0ef71")
      );
    const fileAsset = music
      ? await readMusicRenameFile(this.db, fileAssetId)
      : await this.db
          .selectFrom("file_assets")
          .selectAll()
          .where("id", "=", fileAssetId)
          .executeTakeFirstOrThrow();
    if (
      fileAsset.post_processing_until &&
      (!Number.isFinite(Date.parse(fileAsset.post_processing_until)) ||
        Date.parse(fileAsset.post_processing_until) > Date.now())
    )
      renameConflict(applicationMessage("apiMessage.an_external_post_processor_still_6eab00959d"));
    const bindings = await renameBindings(
      this.db,
      fileAssetId,
      resourceRef,
      this.runtime,
      undefined,
      organize
    );
    const roots = this.roots().filter(
      (root) =>
        root.kind === "library" &&
        root.writable &&
        (!music || (root.id === "library:music" && root.domain === "music")) &&
        (!adult || (root.id === ADULT_ROOT_ID && root.domain === "adult"))
    );
    const moveDomain = moveTargetId !== undefined ? rootMoveDomain(resourceRef) : null;
    if (moveTargetId !== undefined && (!moveDomain || !moveTarget))
      renameConflict(applicationMessage("apiMessage.the_target_root_folder_is_1006d4bfde"));
    const moveRoots = moveDomain ? rootMoveRegisteredRoots(roots, moveDomain) : [];
    const moveRegistered = moveTarget
      ? (await containPath(moveTarget.path, moveRoots).catch(() => null))?.root
      : undefined;
    if (moveTarget && !moveRegistered)
      renameConflict(applicationMessage("apiMessage.the_target_root_folder_is_80a409a241"));
    const proposals = [
      { currentPath: row.currentPath, proposedPath: row.proposedPath, artifactIds: [] as string[] },
      ...row.companions.filter((companion) => companion.status === "ready"),
    ];
    const files: RenameFileEvidence[] = [];
    for (const proposal of proposals) {
      if (!proposal.proposedPath)
        renameConflict(applicationMessage("apiMessage.a_companion_target_is_not_cbf12afef1"));
      const source = await containPath(proposal.currentPath, moveTarget ? moveRoots : roots);
      const target = await containPath(proposal.proposedPath, moveTarget ? moveRoots : roots);
      if (moveTarget) {
        if (target.root.id !== moveRegistered!.id)
          renameConflict(applicationMessage("apiMessage.the_move_target_left_its_0bc2b767ee"));
        await containPath(proposal.proposedPath, [
          { id: "root-folder", kind: "library", path: moveTarget.path, writable: true },
        ]).catch(() =>
          renameConflict(applicationMessage("apiMessage.the_move_target_is_outside_5d2ce7ef31"))
        );
      } else if (source.root.id !== target.root.id)
        renameConflict(applicationMessage("apiMessage.rename_must_stay_within_its_8e13b11dfe"));
      const snapshot = await sourceContentSnapshot(proposal.currentPath);
      if (snapshot.identity.linkCount !== 1)
        renameConflict(
          applicationMessage("apiMessage.shared_or_uncertain_hardlink_ownership_8b7ca59614")
        );
      const stat = await statIdentity(proposal.currentPath);
      if (
        stat.deviceId !== snapshot.identity.deviceId ||
        stat.inode !== snapshot.identity.inode ||
        stat.sizeBytes !== snapshot.identity.sizeBytes
      )
        renameConflict(
          applicationMessage("apiMessage.the_source_changed_while_reviewing_66e1bcd93c")
        );
      if (
        proposal.currentPath === fileAsset.path &&
        (stat.deviceId !== fileAsset.device_id ||
          stat.inode !== fileAsset.inode ||
          stat.sizeBytes !== Number(fileAsset.size_bytes) ||
          stat.mtime !== fileAsset.mtime)
      )
        renameConflict(
          applicationMessage("apiMessage.the_catalogued_media_identity_changed_9bfa42fdf6")
        );
      const aliases = await this.db
        .selectFrom("file_assets")
        .select("id")
        .where("device_id", "=", stat.deviceId)
        .where("inode", "=", stat.inode)
        .execute();
      if (
        aliases.some((alias) => alias.id !== fileAssetId) ||
        (proposal.currentPath !== fileAsset.path && aliases.length)
      )
        renameConflict(
          applicationMessage("apiMessage.another_fileasset_claims_the_source_c03fb9dd58")
        );
      const claims = await this.db
        .selectFrom("ownership_claims")
        .innerJoin("physical_files", "physical_files.id", "ownership_claims.physical_file_id")
        .select([
          "ownership_claims.owner_kind",
          "ownership_claims.owner_ref",
          "ownership_claims.path",
        ])
        .where("physical_files.device_id", "=", stat.deviceId)
        .where("physical_files.inode", "=", stat.inode)
        .where("ownership_claims.active", "=", 1)
        .execute();
      if (
        claims.some(
          (claim) =>
            claim.owner_kind !== "library" ||
            claim.owner_ref !== fileAssetId ||
            claim.path !== proposal.currentPath
        )
      )
        renameConflict(
          applicationMessage("apiMessage.the_ownership_graph_contains_another_e861b7c428")
        );
      files.push({
        sourcePath: proposal.currentPath,
        targetPath: proposal.proposedPath,
        sha256: snapshot.sha256,
        deviceId: stat.deviceId,
        inode: stat.inode,
        sizeBytes: stat.sizeBytes,
        sourceContainment: await captureTargetContainment(source.root.path, proposal.currentPath),
        targetContainment: await captureTargetContainment(target.root.path, proposal.proposedPath),
        artifactIds: proposal.artifactIds,
      });
    }
    await assertRenameTorrentOwnership(this.db, files);
    const plan = await planImport({
      files: files.map((file, index) => ({
        sourcePath: file.sourcePath,
        targetPath: file.targetPath,
        sourceContentSha256: file.sha256,
        role: index === 0 ? ("media" as const) : ("auto" as const),
      })),
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
      preserveSource: false,
      probeCapabilities: false,
    });
    if (moveTarget) {
      if (plan.collisions.length)
        renameConflict(
          applicationMessage("apiMessage.the_root_move_requires_unoccupied_a308719094")
        );
      // Cross-device relocations use the separately scoped descriptor-bound copy/retirement path.
      assertRootMoveExecutionSupported(plan);
      await assertRootMoveFilesystemsSupported(plan);
    } else if (
      plan.collisions.length ||
      plan.files.some((file) => file.crossDevice || isCopiedMove(file) || file.strategy !== "move")
    )
      renameConflict(
        applicationMessage("apiMessage.rename_requires_unoccupied_targets_on_62099e75f9")
      );
    for (const file of files) {
      if (
        !(await verifyTargetContainment(file.sourceContainment)) ||
        !(await verifyTargetContainment(file.targetContainment))
      )
        renameConflict(
          applicationMessage("apiMessage.library_containment_changed_during_review_ea093c4ebe")
        );
    }
    const freshService = new RenamePreviewService(this.db, this.runtime as Runtime);
    const freshMove =
      moveTargetId !== undefined
        ? await freshService.rootMovePreview(resourceRef, moveTargetId, override)
        : undefined;
    const fresh =
      moveTargetId !== undefined
        ? freshMove
        : organizationContext
          ? await freshService.organizationSelectedRows(organizationContext, [fileAssetId])
          : organize && resourceRef.startsWith("album:")
            ? await freshService.organizationSelection(resourceRef, [fileAssetId])
            : await freshService.preview(resourceRef, organize);
    if (
      !fresh ||
      fresh.truncated ||
      (moveTarget !== undefined &&
        JSON.stringify(freshMove?.targetRoot) !== JSON.stringify(moveTarget)) ||
      (organize &&
        "organizationRevision" in fresh &&
        preview &&
        "organizationRevision" in preview &&
        fresh.organizationRevision !== preview.organizationRevision) ||
      JSON.stringify(fresh.rows.find((candidate) => candidate.fileAssetId === fileAssetId)) !==
        JSON.stringify(row) ||
      (await renameBindings(
        this.db,
        fileAssetId,
        resourceRef,
        this.runtime,
        undefined,
        organize
      )) !== bindings
    )
      renameConflict(applicationMessage("apiMessage.the_rename_proposal_changed_while_184e0e3259"));
    const cancelled = await this.db
      .selectFrom("rename_operations")
      .select("plan_id")
      .where("file_asset_id", "=", fileAssetId)
      .where("status", "=", "cancelled")
      .orderBy("updated_at", "desc")
      .orderBy("plan_id")
      .limit(1)
      .executeTakeFirst();
    let rootMove: RootMoveEvidence | undefined;
    if (moveTarget) {
      const owners = JSON.parse(bindings) as {
        movieRepresentations: { id: string }[];
        episodeRepresentations: { id: string }[];
      };
      const representationIds = [
        ...new Set(
          [...owners.movieRepresentations, ...owners.episodeRepresentations].map((rep) => rep.id)
        ),
      ].sort();
      if (!representationIds.length)
        renameConflict(applicationMessage("apiMessage.bind_this_file_to_a_eb6df8c35d"));
      rootMove = {
        version: 1,
        targetRootFolderId: moveTarget.id,
        targetRootPath: moveTarget.path,
        registeredRootId: moveRegistered!.id,
        representationIds,
        ...(movePreview?.override ? { override: movePreview.override } : {}),
      };
    }
    const token = createHash("sha256")
      .update(
        JSON.stringify({
          version: 1,
          resourceRef,
          fileAsset,
          row,
          bindings,
          files,
          afterCancellation: cancelled?.plan_id ?? null,
          ...(rootMove ? { rootMove } : {}),
        })
      )
      .digest("hex");
    plan.id = `rename-${token}`;
    plan.correlationId = plan.id;
    plan.captureTargetIdentity = true;
    for (const file of plan.files) file.sourceLinkCount = 1;
    return {
      version: 1,
      resourceRef,
      fileAsset,
      row,
      bindings,
      files,
      plan,
      token,
      ...(rootMove ? { rootMove } : {}),
    };
  }
}
