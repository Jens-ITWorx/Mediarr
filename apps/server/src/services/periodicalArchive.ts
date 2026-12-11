import { createHash } from "node:crypto";
import { opendir, lstat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, sql, isPostgresDb, type Db } from "@mediarr/database";
import { JobEngine, type JobContext } from "@mediarr/jobs";
import { PeriodicalRepository } from "@mediarr/periodicals";
import type { Runtime } from "./runtime.js";
import {
  captureTargetContainment,
  containPath,
  isWithin,
  realPathAllowingMissing,
  sourceContentSnapshot,
  statIdentity,
  planImport,
  caseFoldSibling,
  planRenameCompanions,
  reviewedRelocationSupport,
  type RegisteredRoot,
} from "@mediarr/storage";
import { ADULT_ROOT_ID } from "./adultScope.js";
import { RENAME_OTHER_DOMAIN_FILE_TABLES } from "./adultRename.js";
import type { RenameEvidence, RenameFileEvidence } from "./renameEvidence.js";

function conflict(): never {
  throw new AppError(
    ErrorCode.CONFLICT,
    "Periodical archive evidence changed or is incomplete. Review the issue and registered target again.",
    409
  );
}
export const isPeriodicalArchiveRef = (ref: string) => /^periodical-issue:[^:]+$/.test(ref);
const witnessSchema = z
  .object({
    kind: z.literal("periodical-archive"),
    version: z.literal(1),
    issueIdentityId: z.string().min(1),
    publicationIdentityId: z.string().min(1),
    targetRootFolderId: z.string().min(1),
    targetRootPath: z.string().min(1),
    registeredRootId: z.string().min(1),
    sourceMtimeNs: z.string().regex(/^\d+$/),
    sourceCtimeNs: z.string().regex(/^\d+$/),
    policy: z
      .object({
        publicationId: z.string().min(1),
        revision: z.string().uuid(),
        action: z.literal("archive"),
        keepLatest: z.number().int().min(1).max(10_000),
        targetRootFolderId: z.string().min(1),
        actorId: z.string().uuid(),
        excludedIssueId: z.string().nullable(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type PeriodicalArchivePolicyEvidence = NonNullable<z.infer<typeof witnessSchema>["policy"]>;
export type PeriodicalArchiveEvidence = z.infer<typeof witnessSchema>;

export async function readPeriodicalArchivePolicy(
  db: Db,
  publicationId: string,
  expectedRevision: string,
  excludedIssueId: string | null = null
): Promise<PeriodicalArchivePolicyEvidence> {
  let query = db
    .selectFrom("periodical_publications")
    .selectAll()
    .where("identity_id", "=", publicationId);
  if (db.isTransaction && isPostgresDb(db)) query = query.forShare();
  const publication = await query.executeTakeFirst();
  if (
    !publication ||
    publication.retention_action !== "archive" ||
    publication.retention_revision !== expectedRevision ||
    !publication.archive_root_folder_id ||
    !publication.archive_actor_id ||
    !publication.retention_keep_latest
  )
    conflict();
  const policy = witnessSchema.shape.policy.unwrap().safeParse({
    publicationId,
    revision: expectedRevision,
    action: "archive",
    keepLatest: publication.retention_keep_latest,
    targetRootFolderId: publication.archive_root_folder_id,
    actorId: publication.archive_actor_id,
    excludedIssueId,
  });
  if (!policy.success) conflict();
  const actor = await db
    .selectFrom("users")
    .select(["role", "disabled_at"])
    .where("id", "=", policy.data.actorId)
    .executeTakeFirst();
  if (!actor || actor.role !== "admin" || actor.disabled_at !== null) conflict();
  return policy.data;
}

export async function assertPeriodicalArchivePolicy(
  db: Db,
  witness: PeriodicalArchiveEvidence,
  fileAssetId: string
): Promise<void> {
  const policy = witness.policy;
  if (!policy) return;
  const current = await readPeriodicalArchivePolicy(
    db,
    witness.publicationIdentityId,
    policy.revision,
    policy.excludedIssueId
  );
  if (
    JSON.stringify(current) !== JSON.stringify(policy) ||
    policy.publicationId !== witness.publicationIdentityId ||
    policy.targetRootFolderId !== witness.targetRootFolderId ||
    policy.excludedIssueId === witness.issueIdentityId
  )
    conflict();
  const issue = await db
    .selectFrom("periodical_issues as i")
    .innerJoin("file_assets as f", "f.id", "i.file_asset_id")
    .select(["i.identity_id", "i.published_at", "i.created_at"])
    .where("i.identity_id", "=", witness.issueIdentityId)
    .where("i.publication_identity_id", "=", policy.publicationId)
    .where("f.id", "=", fileAssetId)
    .where("f.missing_since", "is", null)
    .executeTakeFirst();
  if (!issue) conflict();
  const date = issue.published_at ?? issue.created_at;
  const newer = await db
    .selectFrom("periodical_issues as i")
    .innerJoin("file_assets as f", "f.id", "i.file_asset_id")
    .select((eb) => eb.fn.countAll<number>().as("count"))
    .where("i.publication_identity_id", "=", policy.publicationId)
    .where("f.missing_since", "is", null)
    .where(
      sql<boolean>`(coalesce(i.published_at,i.created_at) > ${date} or (coalesce(i.published_at,i.created_at) = ${date} and i.identity_id > ${issue.identity_id}))`
    )
    .executeTakeFirstOrThrow();
  if (Number(newer.count) < policy.keepLatest) conflict();
}

/** Re-admit a server-reviewed digest without rehashing while holding a database writer. */
export async function assertPeriodicalArchiveSource(evidence: RenameEvidence): Promise<void> {
  const witness = parsePeriodicalArchiveWitness(evidence.periodicalArchive);
  const file = evidence.files[0];
  if (!file || evidence.files.length !== 1) conflict();
  const current = await lstat(file.sourcePath, { bigint: true });
  if (
    !current.isFile() ||
    String(current.dev) !== file.deviceId ||
    String(current.ino) !== file.inode ||
    Number(current.size) !== file.sizeBytes ||
    current.nlink !== 1n ||
    String(current.mtimeNs) !== witness.sourceMtimeNs ||
    String(current.ctimeNs) !== witness.sourceCtimeNs
  )
    conflict();
}
const bindingSchema = z
  .object({
    kind: z.literal("periodical-archive"),
    version: z.literal(1),
    ownership: z
      .object({
        issueIdentityId: z.string(),
        publicationIdentityId: z.string(),
        fileAssetId: z.string(),
      })
      .strict(),
    issue: z
      .object({
        title: z.string(),
        volumeId: z.string(),
        format: z.string().nullable(),
        monitored: z.number(),
        wanted: z.number(),
      })
      .strict(),
    publication: z
      .object({
        rootFolder: z.string().nullable(),
        formats: z.string(),
        monitored: z.number(),
        retention: z.number().nullable(),
        updatedAt: z.string(),
      })
      .strict(),
  })
  .strict();

export function parsePeriodicalArchiveWitness(value: unknown): PeriodicalArchiveEvidence {
  const parsed = witnessSchema.safeParse(value);
  if (!parsed.success) conflict();
  return parsed.data;
}
export function periodicalArchiveOwnershipBindings(raw: string): string {
  try {
    const value = bindingSchema.parse(JSON.parse(raw));
    return JSON.stringify({ kind: value.kind, version: value.version, ownership: value.ownership });
  } catch {
    return conflict();
  }
}
export async function readPeriodicalArchiveBindings(
  db: Db,
  fileAssetId: string,
  ref: string
): Promise<string> {
  if (!isPeriodicalArchiveRef(ref)) conflict();
  const owners = await db
    .selectFrom("periodical_issues")
    .selectAll()
    .where("file_asset_id", "=", fileAssetId)
    .limit(2)
    .execute();
  const issue = owners[0];
  if (owners.length !== 1 || !issue || issue.identity_id !== ref.slice("periodical-issue:".length))
    conflict();
  const publication = await db
    .selectFrom("periodical_publications")
    .selectAll()
    .where("identity_id", "=", issue.publication_identity_id)
    .executeTakeFirst();
  if (!publication) conflict();
  for (const table of [
    ...RENAME_OTHER_DOMAIN_FILE_TABLES.filter((table) => table !== "periodical_issues"),
    "movie_edition_files",
    "movie_representation_files",
    "episode_file_mappings",
    "episode_representation_files",
  ] as const) {
    if (
      await db
        .selectFrom(table)
        .select("file_asset_id")
        .where("file_asset_id", "=", fileAssetId)
        .limit(1)
        .executeTakeFirst()
    )
      conflict();
  }
  return JSON.stringify({
    kind: "periodical-archive",
    version: 1,
    ownership: {
      issueIdentityId: issue.identity_id,
      publicationIdentityId: issue.publication_identity_id,
      fileAssetId,
    },
    issue: {
      title: issue.title,
      volumeId: issue.volume_id,
      format: issue.format,
      monitored: issue.monitored,
      wanted: issue.wanted,
    },
    publication: {
      rootFolder: publication.root_folder,
      formats: publication.formats,
      monitored: publication.monitored,
      retention: publication.retention_keep_latest,
      updatedAt: publication.updated_at,
    },
  });
}
async function targetRoot(db: Db, roots: RegisteredRoot[], targetId: string) {
  const target = await db
    .selectFrom("root_folders")
    .selectAll()
    .where("id", "=", targetId)
    .where("domain", "=", "periodical")
    .executeTakeFirst();
  if (!target) conflict();
  const contained = await containPath(
    target.path,
    roots.filter((root) => root.kind === "library" && root.domain === "periodical" && root.writable)
  ).catch(conflict);
  for (const root of roots.filter((root) => root.id === ADULT_ROOT_ID || root.domain === "adult")) {
    const privateRoot = await realPathAllowingMissing(root.path);
    if (isWithin(privateRoot, contained.realPath) || isWithin(contained.realPath, privateRoot))
      conflict();
  }
  // A configured target must already exist; missing directories are created only beneath it by the journal.
  const identity = await statIdentity(target.path).catch(conflict);
  if (identity.sizeBytes < 0) conflict();
  if (!(await lstat(target.path)).isDirectory()) conflict();
  return { target, root: contained.root };
}
export async function assertPeriodicalArchiveTarget(
  db: Db,
  roots: RegisteredRoot[],
  witness: PeriodicalArchiveEvidence
): Promise<void> {
  const proof = parsePeriodicalArchiveWitness(witness);
  const { target, root } = await targetRoot(db, roots, proof.targetRootFolderId);
  if (target.path !== proof.targetRootPath || root.id !== proof.registeredRootId) conflict();
}

export async function periodicalArchiveTargets(db: Db, roots: RegisteredRoot[]) {
  const folders = await db
    .selectFrom("root_folders")
    .select(["id", "label"])
    .where("domain", "=", "periodical")
    .orderBy("id")
    .limit(101)
    .execute();
  const targets: { id: string; label: string }[] = [];
  for (const folder of folders.slice(0, 100)) {
    try {
      await targetRoot(db, roots, folder.id);
      targets.push(folder);
    } catch {
      /* Not currently proven. */
    }
  }
  return { targets, incomplete: folders.length > 100 };
}
export async function assertPeriodicalArchiveFolder(
  db: Db,
  roots: RegisteredRoot[],
  targetId: string
): Promise<void> {
  await targetRoot(db, roots, targetId);
}

/** Single registered issue file; source bytes, ownership and target are re-proved by the common rename journal. */
export async function reviewPeriodicalArchive(
  db: Db,
  roots: RegisteredRoot[],
  ref: string,
  fileAssetId: string,
  targetId: string,
  assertTorrent: (
    db: Db,
    files: readonly Pick<RenameFileEvidence, "sourcePath" | "deviceId" | "inode">[]
  ) => Promise<void>,
  policy?: PeriodicalArchivePolicyEvidence,
  signal?: AbortSignal
): Promise<RenameEvidence> {
  const bindings = await readPeriodicalArchiveBindings(db, fileAssetId, ref);
  const parsed = bindingSchema.parse(JSON.parse(bindings));
  const fileAsset = await db
    .selectFrom("file_assets")
    .selectAll()
    .where("id", "=", fileAssetId)
    .executeTakeFirst();
  if (
    !fileAsset ||
    fileAsset.missing_since ||
    !fileAsset.mtime ||
    (fileAsset.post_processing_until &&
      (!Number.isFinite(Date.parse(fileAsset.post_processing_until)) ||
        Date.parse(fileAsset.post_processing_until) > Date.now()))
  )
    conflict();
  const eligible = roots.filter(
    (root) => root.kind === "library" && root.domain === "periodical" && root.writable
  );
  const source = await containPath(fileAsset.path, eligible).catch(conflict);
  const { target, root } = await targetRoot(db, roots, targetId);
  for (const privateRoot of roots.filter(
    (entry) => entry.id === ADULT_ROOT_ID || entry.domain === "adult"
  ))
    if (isWithin(await realPathAllowingMissing(privateRoot.path), source.realPath)) conflict();
  const relative = path.relative(parsed.publication.rootFolder ?? source.root.path, fileAsset.path);
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep).includes("..")) conflict();
  const targetPath = path.resolve(target.path, relative);
  if (targetPath === path.resolve(fileAsset.path)) conflict();
  const destination = await containPath(targetPath, [root]).catch(conflict);
  if (!isWithin(await realPathAllowingMissing(target.path), destination.realPath)) conflict();
  if (await caseFoldSibling(targetPath)) conflict();
  if (
    await db
      .selectFrom("file_assets")
      .select("id")
      .where("path", "=", targetPath)
      .limit(1)
      .executeTakeFirst()
  )
    conflict();
  const names: string[] = [];
  const directory = await opendir(path.dirname(fileAsset.path));
  for await (const entry of directory) {
    names.push(entry.name);
    if (names.length > 2000) conflict();
  }
  // Refuse unsupported companion moves rather than orphaning a sidecar or inventing ownership.
  if (
    planRenameCompanions({ sourcePath: fileAsset.path, targetPath, names }).some(
      (entry) => entry.status !== "preserved"
    )
  )
    conflict();
  const snapshot = await sourceContentSnapshot(fileAsset.path, undefined, signal);
  const identity = await statIdentity(fileAsset.path);
  if (
    snapshot.identity.linkCount !== 1 ||
    identity.linkCount !== 1 ||
    identity.deviceId !== fileAsset.device_id ||
    identity.inode !== fileAsset.inode ||
    identity.sizeBytes !== Number(fileAsset.size_bytes) ||
    identity.mtime !== fileAsset.mtime ||
    identity.deviceId !== snapshot.identity.deviceId ||
    identity.inode !== snapshot.identity.inode
  )
    conflict();
  const claims = await db
    .selectFrom("ownership_claims as c")
    .innerJoin("physical_files as p", "p.id", "c.physical_file_id")
    .select(["c.owner_kind", "c.owner_ref", "c.path"])
    .where("p.device_id", "=", identity.deviceId)
    .where("p.inode", "=", identity.inode)
    .where("c.active", "=", 1)
    .limit(3)
    .execute();
  if (
    claims.length !== 1 ||
    claims[0]?.owner_kind !== "library" ||
    claims[0].owner_ref !== fileAssetId ||
    claims[0].path !== fileAsset.path
  )
    conflict();
  const aliases = await db
    .selectFrom("file_assets")
    .select("id")
    .where("device_id", "=", identity.deviceId)
    .where("inode", "=", identity.inode)
    .limit(2)
    .execute();
  if (aliases.length !== 1 || aliases[0]?.id !== fileAssetId) conflict();
  const files: RenameFileEvidence[] = [
    {
      sourcePath: fileAsset.path,
      targetPath,
      deviceId: identity.deviceId,
      inode: identity.inode,
      sizeBytes: identity.sizeBytes,
      sha256: snapshot.sha256,
      sourceContainment: await captureTargetContainment(source.root.path, fileAsset.path),
      targetContainment: await captureTargetContainment(root.path, targetPath),
      artifactIds: [],
    },
  ];
  await assertTorrent(db, files);
  const plan = await planImport({
    files: [
      {
        sourcePath: fileAsset.path,
        targetPath,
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
    plan.files.some(
      (file) => file.strategy !== "move" || (file.crossDevice && process.platform !== "linux")
    )
  )
    conflict();
  if (await reviewedRelocationSupport(plan.files.filter((file) => file.crossDevice))) conflict();
  const witness: PeriodicalArchiveEvidence = {
    kind: "periodical-archive",
    version: 1,
    issueIdentityId: parsed.ownership.issueIdentityId,
    publicationIdentityId: parsed.ownership.publicationIdentityId,
    targetRootFolderId: target.id,
    targetRootPath: target.path,
    registeredRootId: root.id,
    sourceMtimeNs: snapshot.mtimeNs,
    sourceCtimeNs: snapshot.ctimeNs,
    ...(policy ? { policy } : {}),
  };
  await assertPeriodicalArchivePolicy(db, witness, fileAssetId);
  const row = {
    fileAssetId,
    currentPath: fileAsset.path,
    proposedPath: targetPath,
    status: "ready" as const,
    representation: parsed.issue.format,
    quality: null,
    releaseGroup: null,
    warnings: [
      "Archive relocation preserves this issue identity and monitoring; no recycle or purge.",
    ],
    companions: [],
    companionsTruncated: false,
  };
  const cancelled = await db
    .selectFrom("rename_operations")
    .select("plan_id")
    .where("file_asset_id", "=", fileAssetId)
    .where("resource_ref", "=", ref)
    .where("status", "=", "cancelled")
    .orderBy("updated_at", "desc")
    .orderBy("plan_id")
    .limit(1)
    .executeTakeFirst();
  if ((await readPeriodicalArchiveBindings(db, fileAssetId, ref)) !== bindings) conflict();
  const token = createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        ref,
        fileAsset,
        row,
        bindings,
        files,
        periodicalArchive: witness,
        afterCancellation: cancelled?.plan_id ?? null,
      })
    )
    .digest("hex");
  plan.id = `rename-${token}`;
  plan.correlationId = plan.id;
  plan.captureTargetIdentity = true;
  plan.files[0]!.sourceLinkCount = 1;
  return {
    version: 1,
    resourceRef: ref,
    fileAsset,
    row,
    bindings,
    files,
    plan,
    token,
    periodicalArchive: witness,
  };
}

export async function recordPeriodicalArchive(
  db: Db,
  roots: RegisteredRoot[],
  evidence: RenameEvidence
): Promise<void> {
  if (!evidence.periodicalArchive) return;
  const witness = parsePeriodicalArchiveWitness(evidence.periodicalArchive);
  await assertPeriodicalArchiveTarget(db, roots, witness);
  const media = evidence.files[0];
  if (!media || evidence.files.length !== 1) conflict();
  const file = await db
    .selectFrom("file_assets")
    .selectAll()
    .where("id", "=", evidence.fileAsset.id)
    .executeTakeFirst();
  const identity = await statIdentity(media.targetPath);
  const target = await sourceContentSnapshot(media.targetPath);
  if (
    !file ||
    file.path !== media.targetPath ||
    file.device_id !== identity.deviceId ||
    file.inode !== identity.inode ||
    file.mtime !== identity.mtime ||
    Number(file.size_bytes) !== identity.sizeBytes ||
    target.sha256 !== media.sha256 ||
    target.identity.linkCount !== 1 ||
    target.identity.deviceId !== identity.deviceId ||
    target.identity.inode !== identity.inode ||
    target.identity.sizeBytes !== identity.sizeBytes
  )
    conflict();
  const claim = await db
    .selectFrom("ownership_claims as c")
    .innerJoin("physical_files as p", "p.id", "c.physical_file_id")
    .select("c.id")
    .where("c.owner_kind", "=", "library")
    .where("c.owner_ref", "=", file.id)
    .where("c.active", "=", 1)
    .where("c.path", "=", file.path)
    .where("p.device_id", "=", identity.deviceId)
    .where("p.inode", "=", identity.inode)
    .where("p.size_bytes", "=", identity.sizeBytes)
    .executeTakeFirst();
  const operation = await db
    .selectFrom("rename_operations")
    .select(["status", "resource_ref", "file_asset_id"])
    .where("plan_id", "=", evidence.plan.id)
    .executeTakeFirst();
  if (
    !claim ||
    operation?.status !== "completed" ||
    operation.resource_ref !== evidence.resourceRef ||
    operation.file_asset_id !== file.id
  )
    conflict();
  if (
    periodicalArchiveOwnershipBindings(
      await readPeriodicalArchiveBindings(db, file.id, evidence.resourceRef)
    ) !== periodicalArchiveOwnershipBindings(evidence.bindings)
  )
    conflict();
  const record = {
    plan_id: evidence.plan.id,
    issue_identity_id: witness.issueIdentityId,
    file_asset_id: file.id,
    target_root_folder_id: witness.targetRootFolderId,
    target_root_path: witness.targetRootPath,
    target_path: media.targetPath,
    device_id: identity.deviceId,
    inode: identity.inode,
    size_bytes: identity.sizeBytes,
    mtime: identity.mtime,
    sha256: target.sha256,
    completed_at: nowIso(),
  };
  const previous = await db
    .selectFrom("periodical_archives")
    .selectAll()
    .where("plan_id", "=", record.plan_id)
    .executeTakeFirst();
  if (previous) {
    if (
      (Object.keys(record) as (keyof typeof record)[]).some(
        (key) => key !== "completed_at" && previous[key] !== record[key]
      )
    )
      conflict();
    return;
  }
  await db.insertInto("periodical_archives").values(record).execute();
}

/** Batched typed receipts; unknown proof protects bytes instead of authorizing retention. */
export async function periodicalArchiveRetentionProof(
  db: Db,
  roots: RegisteredRoot[],
  candidates: readonly { identityId: string; fileAssetId: string; path: string }[]
) {
  const protectedFileAssetIds = new Set<string>();
  const needsReviewFileAssetIds = new Set<string>();
  // Bound metadata observation per invocation. Protection grants no effects and needs no rehash.
  const maximumProofs = 500;
  let measured = 0;
  for (let offset = 0; offset < candidates.length; offset += 250) {
    const batch = candidates.slice(offset, offset + 250);
    const ids = [...new Set(batch.map((candidate) => candidate.fileAssetId))];
    const held = (id: string) => {
      protectedFileAssetIds.add(id);
      needsReviewFileAssetIds.add(id);
    };
    const active = await db
      .selectFrom("rename_operations")
      .select("active_file_asset_id")
      .where("active_file_asset_id", "in", ids)
      .limit(251)
      .execute();
    for (const row of active) if (row.active_file_asset_id) held(row.active_file_asset_id);
    const receipts = await db
      .selectFrom("periodical_archives as a")
      .leftJoin("file_assets as f", "f.id", "a.file_asset_id")
      .leftJoin("rename_operations as o", "o.plan_id", "a.plan_id")
      .leftJoin("import_plans as j", "j.id", "a.plan_id")
      .selectAll("a")
      .select([
        "f.path as current_path",
        "f.device_id as current_device",
        "f.inode as current_inode",
        "f.size_bytes as current_size",
        "f.mtime as current_mtime",
        "f.missing_since",
        "o.status as operation_status",
        "o.resource_ref",
        "o.file_asset_id as operation_file_id",
        "j.status as journal_status",
      ])
      .where("a.file_asset_id", "in", ids)
      .limit(1001)
      .execute();
    if (active.length > 250 || receipts.length > 1000) {
      for (const id of ids) held(id);
      continue;
    }
    const matches = receipts.filter((receipt) => {
      const selected = batch.find((candidate) => candidate.fileAssetId === receipt.file_asset_id);
      return (
        selected &&
        selected.path === receipt.target_path &&
        receipt.current_path === receipt.target_path
      );
    });
    if (!matches.length) continue;
    const folderIds = [...new Set(matches.map((receipt) => receipt.target_root_folder_id))];
    const folders = await db
      .selectFrom("root_folders")
      .select(["id", "domain", "path"])
      .where("id", "in", folderIds)
      .execute();
    const claims = await db
      .selectFrom("ownership_claims as c")
      .innerJoin("physical_files as p", "p.id", "c.physical_file_id")
      .select(["c.owner_ref", "c.path", "p.device_id", "p.inode", "p.size_bytes"])
      .where("c.owner_kind", "=", "library")
      .where("c.owner_ref", "in", ids)
      .where("c.active", "=", 1)
      .limit(1001)
      .execute();
    if (claims.length > 1000) {
      for (const id of ids) held(id);
      continue;
    }
    for (const receipt of matches) {
      if (measured++ >= maximumProofs) {
        held(receipt.file_asset_id);
        continue;
      }
      const selected = batch.find((candidate) => candidate.fileAssetId === receipt.file_asset_id)!;
      try {
        const folder = folders.find((folder) => folder.id === receipt.target_root_folder_id);
        if (
          receipt.missing_since ||
          receipt.current_device !== receipt.device_id ||
          receipt.current_inode !== receipt.inode ||
          Number(receipt.current_size) !== Number(receipt.size_bytes) ||
          receipt.current_mtime !== receipt.mtime ||
          receipt.issue_identity_id !== selected.identityId ||
          receipt.resource_ref !== `periodical-issue:${selected.identityId}` ||
          receipt.operation_status !== "completed" ||
          receipt.operation_file_id !== receipt.file_asset_id ||
          receipt.journal_status !== "completed" ||
          !folder ||
          folder.domain !== "periodical" ||
          folder.path !== receipt.target_root_path ||
          !/^[a-f0-9]{64}$/.test(receipt.sha256)
        )
          conflict();
        const target = await containPath(
          receipt.target_path,
          roots.filter((root) => root.kind === "library" && root.domain === "periodical")
        ).catch(conflict);
        if (!isWithin(await realPathAllowingMissing(receipt.target_root_path), target.realPath))
          conflict();
        const ownClaims = claims.filter((claim) => claim.owner_ref === receipt.file_asset_id);
        if (
          ownClaims.length !== 1 ||
          ownClaims[0]?.path !== receipt.target_path ||
          ownClaims[0].device_id !== receipt.device_id ||
          ownClaims[0].inode !== receipt.inode ||
          Number(ownClaims[0].size_bytes) !== Number(receipt.size_bytes)
        )
          conflict();
        const observed = await lstat(receipt.target_path, { bigint: true });
        if (
          !observed.isFile() ||
          String(observed.dev) !== receipt.device_id ||
          String(observed.ino) !== receipt.inode ||
          Number(observed.size) !== Number(receipt.size_bytes) ||
          new Date(Number(observed.mtimeMs)).toISOString() !== receipt.mtime
        )
          conflict();
        protectedFileAssetIds.add(receipt.file_asset_id);
      } catch {
        held(receipt.file_asset_id);
      }
    }
  }
  return { protectedFileAssetIds, needsReviewFileAssetIds };
}

export const periodicalRetentionArchivePayloadSchema = z
  .object({
    publicationId: z.string().min(1).max(200),
    policyRevision: z.string().uuid(),
    excludeIssueId: z.string().min(1).max(200).optional(),
    afterIssueId: z.string().min(1).max(200).optional(),
    priorHeld: z.literal(true).optional(),
  })
  .strict();

export async function periodicalRetentionPreview(
  db: Db,
  roots: RegisteredRoot[],
  publicationId: string,
  input: { keepLatest: number; action: "recycle" | "archive"; archiveRootFolderId?: string }
) {
  if (!Number.isInteger(input.keepLatest) || input.keepLatest < 1 || input.keepLatest > 10_000)
    conflict();
  if (input.action === "archive") {
    if (!input.archiveRootFolderId) conflict();
    await targetRoot(db, roots, input.archiveRootFolderId);
  }
  const old = (await new PeriodicalRepository(db).downloadedIssues(publicationId)).slice(
    input.keepLatest
  );
  const proof = await periodicalArchiveRetentionProof(db, roots, old);
  const candidates = old.filter((issue) => !proof.protectedFileAssetIds.has(issue.fileAssetId));
  let bytes: number | null = 0;
  for (let offset = 0; offset < candidates.length; offset += 250) {
    const batch = candidates.slice(offset, offset + 250);
    const assets = await db
      .selectFrom("file_assets")
      .select(["id", "path", "size_bytes"])
      .where(
        "id",
        "in",
        batch.map((issue) => issue.fileAssetId)
      )
      .execute();
    if (
      assets.length !== batch.length ||
      assets.some(
        (asset) =>
          !Number.isSafeInteger(Number(asset.size_bytes)) ||
          Number(asset.size_bytes) < 0 ||
          !batch.some((issue) => issue.fileAssetId === asset.id && issue.path === asset.path)
      )
    )
      bytes = null;
    if (bytes !== null) {
      bytes += assets.reduce((sum, asset) => sum + Number(asset.size_bytes), 0);
      if (!Number.isSafeInteger(bytes)) bytes = null;
    }
  }
  return {
    action: input.action,
    keepLatest: input.keepLatest,
    candidateCount: candidates.length,
    bytes,
    protectedCount: proof.protectedFileAssetIds.size,
    needsReviewCount: proof.needsReviewFileAssetIds.size,
    sizeConfidence: "registered" as const,
    requiresFreshProof: true,
    rows: candidates
      .slice(0, 100)
      .map((issue) => ({ issueId: issue.identityId, title: issue.title })),
    incomplete: candidates.length > 100,
  };
}

/** Automatic opt-in uses only a current server-owned policy; no client hash or historic revision is authority. */
export async function queuePeriodicalRetentionArchives(
  db: Db,
  runtime: Pick<
    Runtime,
    | "workbench"
    | "libraryRoots"
    | "effectBroker"
    | "effectBrokerForDatabase"
    | "authorizeDatabaseMutation"
  >,
  input: z.infer<typeof periodicalRetentionArchivePayloadSchema> & { ctx: JobContext }
) {
  const { ctx, ...request } = input;
  const payload = periodicalRetentionArchivePayloadSchema.parse(request);
  const queued: { issueId: string; planId: string; jobId: string }[] = [];
  let held = payload.priorHeld === true;
  const assertActive = ctx.assertActive;
  if (!assertActive) conflict();
  const fence = async () => {
    ctx.signal.throwIfAborted();
    await assertActive();
    ctx.signal.throwIfAborted();
  };
  await fence();
  let policy: PeriodicalArchivePolicyEvidence;
  try {
    policy = await readPeriodicalArchivePolicy(
      db,
      payload.publicationId,
      payload.policyRevision,
      payload.excludeIssueId ?? null
    );
    await targetRoot(db, runtime.workbench.roots(), policy.targetRootFolderId);
    const job = await db
      .selectFrom("jobs")
      .select(["actor_user_id", "type", "resource_ref", "payload"])
      .where("id", "=", ctx.jobId)
      .executeTakeFirst();
    if (
      !job ||
      job.type !== "periodicals.archive-retention" ||
      job.actor_user_id !== policy.actorId ||
      job.resource_ref !== `periodical:${payload.publicationId}` ||
      JSON.stringify(periodicalRetentionArchivePayloadSchema.parse(JSON.parse(job.payload))) !==
        JSON.stringify(payload)
    )
      conflict();
  } catch {
    return { queued, held: true, reason: "policy-or-target-changed", continued: false };
  }
  const all = (await new PeriodicalRepository(db).downloadedIssues(payload.publicationId)).slice(
    policy.keepLatest
  );
  const position = payload.afterIssueId
    ? all.findIndex((issue) => issue.identityId === payload.afterIssueId)
    : -1;
  if (payload.afterIssueId && position < 0)
    return { queued, held: true, reason: "continuation-selection-changed", continued: false };
  const tail = all.slice(position + 1);
  await ctx.setProgress(0, tail.length, "issues", "reviewing");
  const proof = await periodicalArchiveRetentionProof(db, runtime.workbench.roots(), tail);
  const { RenameOperationsService } = await import("./renameOperations.js");
  let attempts = 0;
  let last: string | null = null;
  let processed = 0;
  for (const issue of tail) {
    processed++;
    last = issue.identityId;
    if (
      issue.identityId === payload.excludeIssueId ||
      proof.protectedFileAssetIds.has(issue.fileAssetId)
    )
      continue;
    if (attempts >= 10) {
      processed--;
      break;
    }
    attempts++;
    await fence();
    try {
      // Full content review is outside the database writer; admission only re-proves kernel fingerprints.
      const evidence = await new RenameOperationsService(
        db,
        runtime
      ).evidence.reviewPeriodicalArchive(
        `periodical-issue:${issue.identityId}`,
        issue.fileAssetId,
        policy.targetRootFolderId,
        policy,
        ctx.signal
      );
      await fence();
      const admit = async (trx: Db) => {
        await assertActive(trx);
        const service = new RenameOperationsService(trx, {
          ...runtime,
          effectBroker: runtime.effectBrokerForDatabase(trx),
        });
        const planId = await service.admitPeriodicalArchive(evidence, policy.actorId);
        const jobId = await new JobEngine(trx).enqueue(
          "library.rename",
          { planId },
          {
            actorUserId: policy.actorId,
            resourceRef: evidence.resourceRef,
            correlationId: planId,
            idempotencyKey: planId,
            maxAttempts: 1,
            parentJobId: ctx.jobId,
          }
        );
        await assertActive(trx);
        return { issueId: issue.identityId, planId, jobId };
      };
      queued.push(
        await (ctx.withActiveTransaction
          ? ctx.withActiveTransaction(admit)
          : db.transaction().execute(admit))
      );
    } catch {
      ctx.signal.throwIfAborted();
      held = true;
    }
  }
  held ||= proof.needsReviewFileAssetIds.size > 0;
  await ctx.setProgress(processed, tail.length, "issues", "reviewing");
  let continued = false;
  if (attempts > 0 && processed > 0 && processed < tail.length && last) {
    await fence();
    const next = {
      ...payload,
      afterIssueId: tail[processed - 1]!.identityId,
      ...(held ? { priorHeld: true as const } : {}),
    };
    await ctx.enqueueChild("periodicals.archive-retention", next, {
      actorUserId: policy.actorId,
      resourceRef: `periodical:${payload.publicationId}`,
      idempotencyKey: `periodical-archive-policy:${payload.publicationId}:${payload.policyRevision}:${next.afterIssueId}`,
      maxAttempts: 1,
    });
    continued = true;
  }
  return { queued, held, ...(held ? { reason: "some-issues-need-review" } : {}), continued };
}
