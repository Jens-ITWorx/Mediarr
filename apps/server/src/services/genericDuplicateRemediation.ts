import { applicationMessage } from "@mediarr/contracts/api-messages";
import { recordDuplicatePrivacy } from "./integrityDuplicatePrivacy.js";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db, type OwnershipOwnerKind } from "@mediarr/database";
import type { EffectBroker } from "@mediarr/effects";
import {
  mediaIntegritySourceSnapshot,
  MusicDedupExecutor,
  type BrokenHardlinkCandidate,
  type MusicDedupPlanV2,
  type MusicDedupReport,
  type OwnerRef,
  type OwnershipGraph,
} from "@mediarr/storage";
import { containPath, type ContainedPath, type RegisteredRoot } from "@mediarr/workbench";

const CORRELATION_PREFIX = "integrity-generic-duplicate-remediation";
const MAX_CANDIDATES = 50;
const PREPARATION_FAILURE = "Cannot prove a safe exact-byte remediation.";
const REVIEW_FAILURE = "Duplicate-copy remediation stopped for operator review.";
const SAFE_PREPARATION_FAILURES = new Set([
  "Files are not byte-identical; matching names and sizes are only evidence",
]);

export interface GenericDuplicateCandidateView {
  id: string;
  libraryRootId: string | null;
  domain: string | null;
  relativePath: string | null;
  sizeBytes: number;
  wasteBytes: number;
  ready: boolean;
  blockers: string[];
}

export interface GenericDuplicateRemediationView {
  id: string;
  candidateId: string;
  revision: string;
  status: string;
  phase: "planned" | "placed_backup_retained" | "finalized" | "needs_review";
  sizeBytes: number;
  retainedBytes: number;
  reclaimedBytes: number;
  executable: boolean;
  reason: string | null;
}

interface EvaluatedCandidate {
  evidence: BrokenHardlinkCandidate;
  id: string;
  library: ContainedPath | null;
  download: ContainedPath | null;
  blockers: string[];
}

/** Converts ownership-graph evidence into a privacy-safe, fully revalidated hardlink repair. */
export class GenericDuplicateRemediationService {
  constructor(
    private readonly db: Db,
    private readonly roots: () => RegisteredRoot[],
    private readonly broker: EffectBroker,
    private readonly ownership: OwnershipGraph,
    private readonly authorizeVisibility: (evidence: unknown) => Promise<void> = async () => {}
  ) {}

  async candidates(): Promise<{
    candidates: GenericDuplicateCandidateView[];
    truncated: boolean;
  }> {
    const discovered = await this.discover();
    return {
      candidates: discovered.candidates.map((candidate) => this.candidateView(candidate)),
      truncated: discovered.truncated,
    };
  }

  async remediations(): Promise<{ remediations: GenericDuplicateRemediationView[] }> {
    const rows = await this.db
      .selectFrom("import_plans")
      .select(["id", "status", "plan", "correlation_id", "error"])
      .where("correlation_id", "like", `${CORRELATION_PREFIX}:%`)
      .orderBy("created_at", "desc")
      .limit(50)
      .execute();
    const remediations: GenericDuplicateRemediationView[] = [];
    for (const row of rows) {
      try {
        remediations.push(await this.view(row));
      } catch (error) {
        if (!(error instanceof AppError) || error.statusCode !== 404) throw error;
      }
    }
    return { remediations };
  }

  async prepare(
    candidateId: string,
    correlationId: string
  ): Promise<GenericDuplicateRemediationView> {
    const discovered = await this.discover();
    const candidate = discovered.candidates.find((item) => item.id === candidateId);
    if (!candidate) {
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.the_duplicate_copy_candidate_is_f3ff09d256"),
        404
      );
    }
    if (candidate.blockers.length > 0 || !candidate.library || !candidate.download) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.current_root_ownership_or_physical_87a713b684"),
        409
      );
    }
    let plan: MusicDedupPlanV2;
    try {
      await this.authorizeVisibility(candidate);
      plan = await this.executor(candidate).createCrossRootPlan({
        canonicalRoot: candidate.download.root.path,
        duplicateRoot: candidate.library.root.path,
        canonical: {
          assetId: candidate.evidence.torrent.owner.ownerRef,
          ownerKind: "torrent",
          path: candidate.evidence.torrent.path,
        },
        duplicate: {
          assetId: candidate.evidence.library.owner.ownerRef,
          ownerKind: "library",
          path: candidate.evidence.library.path,
        },
        correlationId: `${CORRELATION_PREFIX}:${candidate.id}:${correlationId}`,
      });
    } catch (error) {
      if (error instanceof AppError && (error.statusCode === 404 || error.statusCode === 403))
        throw error;
      throw new AppError(ErrorCode.CONFLICT, publicPreparationFailure(error), 409);
    }
    return this.view({
      id: plan.id,
      status: "planned",
      plan: JSON.stringify(plan),
      correlation_id: `${CORRELATION_PREFIX}:${candidate.id}:${correlationId}`,
      error: null,
    });
  }

  async execute(id: string, revision: string): Promise<GenericDuplicateRemediationView> {
    const row = await this.requireRemediation(id);
    const plan = this.parsePlan(row.plan, id);
    await recordDuplicatePrivacy(this.db, this.roots(), {
      id: plan.id,
      correlationId: row.correlation_id ?? plan.id,
      plan,
    });
    this.requireRevision(plan, revision);
    this.requireCurrentRoots(plan, true);
    const report = await this.executor(plan).execute(plan.id, plan.revision);
    await this.authorizeVisibility(plan);
    if (report.status !== "completed") throw this.reportConflict(report);
    await this.refreshLibraryAsset(plan.duplicate.assetId, plan.duplicate.path);
    return this.currentView(id);
  }

  async finalize(id: string, revision: string): Promise<GenericDuplicateRemediationView> {
    const row = await this.requireRemediation(id);
    const plan = this.parsePlan(row.plan, id);
    await recordDuplicatePrivacy(this.db, this.roots(), {
      id: plan.id,
      correlationId: row.correlation_id ?? plan.id,
      plan,
    });
    this.requireRevision(plan, revision);
    this.requireCurrentRoots(plan, true);
    const expectedOwners = new Set([
      ownerKey("torrent", plan.canonical.assetId),
      ownerKey("library", plan.duplicate.assetId),
    ]);
    const report = await this.finalizationExecutor(expectedOwners, plan).finalize(
      plan.id,
      plan.revision
    );
    await this.authorizeVisibility(plan);
    if (report.status !== "completed") throw this.reportConflict(report);
    return this.currentView(id);
  }

  async recoverLock(rootId: string): Promise<{ released: boolean; reason: string }> {
    const root = this.roots().find(
      (candidate) => candidate.id === rootId && candidate.kind === "library"
    );
    if (!root)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.the_library_root_is_unavailable_c033742c75"),
        409
      );
    await this.authorizeVisibility(root);
    return this.executor(root).recoverAbandonedLock(root.path);
  }

  private async discover(): Promise<{
    candidates: EvaluatedCandidate[];
    truncated: boolean;
  }> {
    const result = await this.ownership.findBrokenHardlinkCandidates(MAX_CANDIDATES);
    const evaluated: EvaluatedCandidate[] = [];
    for (const item of result.candidates) {
      try {
        await this.authorizeVisibility(item);
        const candidate = await this.evaluate(item);
        await this.authorizeVisibility(candidate);
        evaluated.push(candidate);
      } catch (error) {
        if (!(error instanceof AppError) || error.statusCode !== 404) throw error;
      }
    }
    evaluated.sort((a, b) => a.id.localeCompare(b.id));
    return { candidates: evaluated, truncated: result.truncated };
  }

  private async evaluate(evidence: BrokenHardlinkCandidate): Promise<EvaluatedCandidate> {
    const id = candidateId(evidence);
    const blockers: string[] = [];
    const library = await this.safeContain(
      evidence.library.path,
      this.roots().filter((root) => root.kind === "library")
    );
    const download = await this.safeContain(
      evidence.torrent.path,
      this.roots().filter((root) => root.kind === "downloads")
    );
    if (!library) blockers.push("library-root-unavailable");
    if (!download) blockers.push("download-root-unavailable");
    if (library && !library.root.writable) blockers.push("library-root-read-only");
    if (library && !sameResolvedPath(library.absolutePath, library.realPath))
      blockers.push("library-symlink-path");
    if (download && !sameResolvedPath(download.absolutePath, download.realPath))
      blockers.push("download-symlink-path");

    const [libraryObserved, torrentObserved, libraryStat, torrentStat] = await Promise.all([
      this.ownership.ownersOfPath(evidence.library.path),
      this.ownership.ownersOfPath(evidence.torrent.path),
      lstat(evidence.library.path, { bigint: true }).catch(() => null),
      lstat(evidence.torrent.path, { bigint: true }).catch(() => null),
    ]);
    if (!singleOwner(libraryObserved, evidence.library.physicalFileId, evidence.library.owner))
      blockers.push("library-ownership-ambiguous");
    if (!singleOwner(torrentObserved, evidence.torrent.physicalFileId, evidence.torrent.owner))
      blockers.push("download-ownership-ambiguous");
    if (!libraryStat?.isFile() || !torrentStat?.isFile()) blockers.push("regular-file-required");
    if (libraryStat && torrentStat) {
      if (libraryStat.dev !== torrentStat.dev) blockers.push("different-filesystems");
      if (libraryStat.ino === torrentStat.ino) blockers.push("already-hardlinked");
      if (
        Number(libraryStat.size) !== evidence.sizeBytes ||
        Number(torrentStat.size) !== evidence.sizeBytes
      )
        blockers.push("size-evidence-stale");
      if (Number(libraryStat.nlink) !== 1 || Number(torrentStat.nlink) !== 1)
        blockers.push("unreviewed-hardlink-owners");
      if (
        libraryStat.mode !== torrentStat.mode ||
        libraryStat.uid !== torrentStat.uid ||
        libraryStat.gid !== torrentStat.gid
      )
        blockers.push("access-identity-mismatch");
    }
    if (!(await this.currentLibraryAsset(evidence.library.owner.ownerRef, evidence.library.path)))
      blockers.push("library-record-stale");
    if (
      !(await this.currentTorrentContent(
        evidence.torrent.owner.ownerRef,
        evidence.torrent.path,
        evidence.torrent.physicalFileId
      ))
    )
      blockers.push("torrent-record-stale");
    return { evidence, id, library, download, blockers: [...new Set(blockers)].sort() };
  }

  private candidateView(candidate: EvaluatedCandidate): GenericDuplicateCandidateView {
    return {
      id: candidate.id,
      libraryRootId: candidate.library?.root.id ?? null,
      domain: candidate.library?.root.domain ?? null,
      relativePath: candidate.library?.relativePath ?? null,
      sizeBytes: candidate.evidence.sizeBytes,
      wasteBytes: candidate.evidence.sizeBytes,
      ready: candidate.blockers.length === 0,
      blockers: candidate.blockers,
    };
  }

  private executor(evidence: unknown = null): MusicDedupExecutor {
    return new MusicDedupExecutor(this.db, {
      onPersist: (exec, input) => recordDuplicatePrivacy(exec, this.roots(), input),
      authorizeWrite: async () => {
        const capability = await this.broker.require(
          "FILESYSTEM_DESTRUCTIVE",
          "integrity.generic-duplicate-remediation"
        );
        await this.authorizeVisibility(evidence);
        return capability;
      },
      verifyOwnership: (ownerRef, filePath, ownerKind) =>
        this.verifyExclusiveOwnership(ownerKind, ownerRef, filePath),
    });
  }

  private finalizationExecutor(
    expectedOwners: ReadonlySet<string>,
    evidence: unknown
  ): MusicDedupExecutor {
    return new MusicDedupExecutor(this.db, {
      onPersist: (exec, input) => recordDuplicatePrivacy(exec, this.roots(), input),
      authorizeWrite: async () => {
        const capability = await this.broker.require(
          "FILESYSTEM_DESTRUCTIVE",
          "integrity.generic-duplicate-remediation"
        );
        await this.authorizeVisibility(evidence);
        return capability;
      },
      verifyOwnership: (ownerRef, filePath, ownerKind) =>
        this.verifyReviewedCoOwnership(ownerKind, ownerRef, filePath, expectedOwners),
    });
  }

  private async verifyExclusiveOwnership(
    ownerKind: Extract<OwnershipOwnerKind, "library" | "torrent">,
    ownerRef: string,
    filePath: string
  ): Promise<boolean> {
    if (!(await this.ownerRecordCurrent(ownerKind, ownerRef, filePath))) return false;
    const observed = await this.ownership.ownersOfPath(filePath);
    return Boolean(
      observed &&
      observed.owners.length === 1 &&
      observed.owners[0]!.ownerKind === ownerKind &&
      observed.owners[0]!.ownerRef === ownerRef
    );
  }

  private async verifyReviewedCoOwnership(
    ownerKind: Extract<OwnershipOwnerKind, "library" | "torrent">,
    ownerRef: string,
    filePath: string,
    expectedOwners: ReadonlySet<string>
  ): Promise<boolean> {
    if (!expectedOwners.has(ownerKey(ownerKind, ownerRef))) return false;
    if (!(await this.ownerRecordCurrent(ownerKind, ownerRef, filePath))) return false;
    const observed = await this.ownership.ownersOfPath(filePath);
    if (!observed || observed.owners.length !== expectedOwners.size) return false;
    const actual = new Set(
      observed.owners.map((owner) => ownerKey(owner.ownerKind, owner.ownerRef))
    );
    return (
      actual.size === expectedOwners.size && [...expectedOwners].every((key) => actual.has(key))
    );
  }

  private ownerRecordCurrent(
    kind: Extract<OwnershipOwnerKind, "library" | "torrent">,
    ref: string,
    filePath: string
  ): Promise<boolean> {
    return kind === "library"
      ? this.currentLibraryAsset(ref, filePath).then(Boolean)
      : this.currentTorrentContent(ref, filePath).then(Boolean);
  }

  private async currentLibraryAsset(assetId: string, filePath: string) {
    const row = await this.db
      .selectFrom("file_assets")
      .select(["path", "missing_since", "post_processing_until"])
      .where("id", "=", assetId)
      .executeTakeFirst();
    if (!row || row.missing_since || !sameResolvedPath(row.path, filePath)) return null;
    if (row.post_processing_until) {
      const until = Date.parse(row.post_processing_until);
      if (!Number.isFinite(until) || until > Date.now()) return null;
    }
    return row;
  }

  private async currentTorrentContent(ownerRef: string, filePath: string, physicalFileId?: string) {
    const torrent = await this.db
      .selectFrom("owned_torrents")
      .select("id")
      .where("id", "=", ownerRef)
      .where("missing", "=", 0)
      .executeTakeFirst();
    if (!torrent) return null;
    let query = this.db
      .selectFrom("torrent_content")
      .select(["id", "physical_file_id"])
      .where("torrent_id", "=", ownerRef)
      .where("abs_path", "=", filePath)
      .where("missing", "=", 0);
    if (physicalFileId !== undefined) query = query.where("physical_file_id", "=", physicalFileId);
    return query.executeTakeFirst();
  }

  private async refreshLibraryAsset(assetId: string, filePath: string): Promise<void> {
    const source = await mediaIntegritySourceSnapshot(filePath);
    const now = nowIso();
    await this.db
      .updateTable("file_assets")
      .set({
        size_bytes: source.sizeBytes,
        mtime: source.mtime,
        device_id: source.deviceId,
        inode: source.inode,
        link_count: source.linkCount,
        quick_hash: source.quickHash,
        verified_at: now,
        updated_at: now,
      })
      .where("id", "=", assetId)
      .where("path", "=", filePath)
      .execute();
    await this.ownership.ingestLibraryFile(assetId, filePath, {
      deviceId: source.deviceId,
      inode: source.inode,
      sizeBytes: source.sizeBytes,
      linkCount: source.linkCount,
      mtime: source.mtime,
    });
  }

  private requireCurrentRoots(plan: MusicDedupPlanV2, writable: boolean): void {
    const roots = this.roots();
    const download = roots.find(
      (root) => root.kind === "downloads" && sameResolvedPath(root.path, plan.canonicalRoot)
    );
    const library = roots.find(
      (root) => root.kind === "library" && sameResolvedPath(root.path, plan.duplicateRoot)
    );
    if (!download || !library || (writable && !library.writable)) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.the_independently_reviewed_download_or_10416e9951"),
        409
      );
    }
  }

  private async requireRemediation(id: string) {
    const row = await this.db
      .selectFrom("import_plans")
      .select(["id", "status", "plan", "correlation_id", "error"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row || !row.correlation_id?.startsWith(`${CORRELATION_PREFIX}:`))
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.duplicate_copy_remediation_was_not_f33314a29c"),
        404
      );
    this.parsePlan(row.plan, id);
    await this.authorizeVisibility(this.parsePlan(row.plan, id));
    return row;
  }

  private parsePlan(raw: string, id: string): MusicDedupPlanV2 {
    try {
      const plan = JSON.parse(raw) as MusicDedupPlanV2;
      if (plan.kind === "music-dedup" && plan.version === 2 && plan.id === id) return plan;
    } catch {
      // Stored paths and owner refs remain private on every parsing failure.
    }
    throw new AppError(
      ErrorCode.CONFLICT,
      applicationMessage("apiMessage.duplicate_copy_journal_is_unreadable_2118050669"),
      409
    );
  }

  private requireRevision(plan: MusicDedupPlanV2, revision: string): void {
    if (plan.revision !== revision)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.the_reviewed_remediation_revision_changed_f72356b3b9"),
        409
      );
  }

  private async currentView(id: string): Promise<GenericDuplicateRemediationView> {
    const row = await this.db
      .selectFrom("import_plans")
      .select(["id", "status", "plan", "correlation_id", "error"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    return this.view(row);
  }

  private async view(row: {
    id: string;
    status: string;
    plan: string;
    correlation_id: string | null;
    error: string | null;
  }): Promise<GenericDuplicateRemediationView> {
    const plan = this.parsePlan(row.plan, row.id);
    await this.authorizeVisibility(plan);
    const candidate = parseCandidateCorrelation(row.correlation_id);
    if (!candidate)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.duplicate_copy_correlation_is_unreadable_fb91623df5"),
        409
      );
    const final = await this.db
      .selectFrom("import_plans")
      .select(["status", "error"])
      .where("id", "=", `${row.id}:finalize`)
      .executeTakeFirst();
    const backup = await lstat(plan.backupPath, { bigint: true }).catch(() => null);
    const finalized = final?.status === "completed";
    const needsReview = row.status === "needs_review" || final?.status === "needs_review";
    let executable = true;
    try {
      this.requireCurrentRoots(plan, true);
    } catch {
      executable = false;
    }
    return {
      id: row.id,
      candidateId: candidate,
      revision: plan.revision,
      status: row.status,
      phase: needsReview
        ? "needs_review"
        : finalized
          ? "finalized"
          : row.status === "completed"
            ? "placed_backup_retained"
            : "planned",
      sizeBytes: plan.duplicate.identity.sizeBytes,
      retainedBytes: backup?.isFile() ? Number(backup.size) : 0,
      reclaimedBytes: finalized ? plan.duplicate.identity.sizeBytes : 0,
      executable,
      reason: publicReviewFailure(final?.error ?? row.error),
    };
  }

  private async safeContain(
    filePath: string,
    roots: RegisteredRoot[]
  ): Promise<ContainedPath | null> {
    try {
      return await containPath(filePath, roots);
    } catch {
      return null;
    }
  }

  private reportConflict(report: MusicDedupReport): AppError {
    return new AppError(
      ErrorCode.CONFLICT,
      publicReviewFailure(report.reason) ?? REVIEW_FAILURE,
      409
    );
  }
}

function publicPreparationFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : null;
  return message && SAFE_PREPARATION_FAILURES.has(message) ? message : PREPARATION_FAILURE;
}

function publicReviewFailure(reason: string | null | undefined): string | null {
  return reason ? REVIEW_FAILURE : null;
}

function candidateId(candidate: BrokenHardlinkCandidate): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        candidate.library.physicalFileId,
        candidate.library.owner.ownerKind,
        candidate.library.owner.ownerRef,
        candidate.torrent.physicalFileId,
        candidate.torrent.owner.ownerKind,
        candidate.torrent.owner.ownerRef,
      ])
    )
    .digest("hex");
}

function singleOwner(
  observed: Awaited<ReturnType<OwnershipGraph["ownersOfPath"]>>,
  physicalFileId: string,
  expected: OwnerRef
): boolean {
  return Boolean(
    observed &&
    observed.physicalFileId === physicalFileId &&
    observed.owners.length === 1 &&
    observed.owners[0]!.ownerKind === expected.ownerKind &&
    observed.owners[0]!.ownerRef === expected.ownerRef
  );
}

function ownerKey(kind: OwnershipOwnerKind, ref: string): string {
  return `${kind}\0${ref}`;
}

function sameResolvedPath(a: string, b: string): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function parseCandidateCorrelation(value: string | null): string | null {
  if (!value) return null;
  const [prefix, candidate] = value.split(":");
  return prefix === CORRELATION_PREFIX && candidate && /^[a-f0-9]{64}$/.test(candidate)
    ? candidate
    : null;
}
