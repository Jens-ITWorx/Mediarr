import { retiredTorrentSource } from "./retiredTorrentSource.js";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, sql, type Db } from "@mediarr/database";
import { registerPrivacyCorrelation } from "@mediarr/jobs";
import {
  lstatSourceIdentity,
  sourceContentSnapshot,
  statIdentity,
  type Recycler,
  type SourceObjectIdentity,
  type StatIdentity,
  type OwnershipGraph,
} from "@mediarr/storage";
import { containPath, type ContainedPath, type RegisteredRoot } from "@mediarr/workbench";

const CORRELATION_PREFIX = "integrity-orphan-remediation";
const MAX_CANDIDATES = 200;
const MAX_SCAN_ROWS = 2_000;
const MAX_REVIEWED_ATTEMPTS = 32;
const ORPHAN_LEASE_MS = 60_000;
const executionKey = (id: string) => `orphan-remediation.execution.${id}`;
const proofDigest = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export interface OrphanCandidateView {
  id: string;
  rootId: string;
  domain: string | null;
  relativePath: string;
  sizeBytes: number;
  lastSeenAt: string;
  ready: boolean;
  blockers: string[];
}

export interface OrphanCandidateReport {
  candidates: OrphanCandidateView[];
  truncated: boolean;
  scannedClaims: number;
}

export interface OrphanPreview extends OrphanCandidateView {
  status: "ready";
  sha256: string;
  evidenceToken: string;
}

export interface OrphanApplyResult {
  status: "recycled" | "already-recycled" | "needs-review";
  candidateId: string;
  planId: string;
  recycleItemId: string | null;
  sizeBytes: number;
  mediaBytesHardDeleted: false;
  reason: string | null;
}

interface EvaluatedOrphan {
  id: string;
  claimId: string;
  physicalFileId: string;
  path: string;
  contained: ContainedPath;
  identity: StatIdentity;
  lastSeenAt: string;
  blockers: string[];
  domain: string | null;
  authorityHash?: string;
}

interface OrphanRecyclePlan {
  kind: "integrity-orphan-recycle";
  version: 1;
  id: string;
  candidateId: string;
  evidenceToken: string;
  rootId: string;
  domain: string | null;
  relativePath: string;
  absolutePath: string;
  authorityHash?: string;
  physicalFileId: string;
  identity: StatIdentity;
  sha256: string;
  sizeBytes: number;
  createdAt: string;
  supersedesPlanId?: string;
}

interface OrphanOperationExpected {
  candidateId: string;
  evidenceToken: string;
  physicalFileId: string;
  rootId: string;
  identity: StatIdentity;
  sha256: string;
}

function stableCandidateId(input: {
  physicalFileId: string;
  rootId: string;
  relativePath: string;
  identity: StatIdentity;
  authorityHash?: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        physicalFileId: input.physicalFileId,
        rootId: input.rootId,
        relativePath: input.relativePath,
        identity: input.identity,
        ...(input.authorityHash ? { authorityHash: input.authorityHash } : {}),
      })
    )
    .digest("base64url");
}

function tokenFor(input: {
  candidateId: string;
  rootId: string;
  relativePath: string;
  physicalFileId: string;
  identity: StatIdentity;
  sha256: string;
  authorityHash?: string;
  retryRevision?: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        candidateId: input.candidateId,
        rootId: input.rootId,
        relativePath: input.relativePath,
        physicalFileId: input.physicalFileId,
        identity: input.identity,
        sha256: input.sha256,
        ...(input.authorityHash ? { authorityHash: input.authorityHash } : {}),
        ...(input.retryRevision ? { retryRevision: input.retryRevision } : {}),
      })
    )
    .digest("base64url");
}

function deterministicPlanId(candidateId: string, evidenceToken: string): string {
  return (
    "orphan-" +
    createHash("sha256")
      .update(candidateId + "\u0000" + evidenceToken)
      .digest("hex")
      .slice(0, 48)
  );
}

function sameIdentity(left: StatIdentity, right: StatIdentity): boolean {
  return (
    left.deviceId === right.deviceId &&
    left.inode === right.inode &&
    left.sizeBytes === right.sizeBytes &&
    left.linkCount === right.linkCount &&
    left.mtime === right.mtime
  );
}

function sourceMatchesStat(source: SourceObjectIdentity, expected: StatIdentity): boolean {
  return (
    source.type === "file" &&
    source.deviceId === expected.deviceId &&
    source.inode === expected.inode &&
    source.sizeBytes === expected.sizeBytes &&
    source.linkCount === expected.linkCount
  );
}

/**
 * Reviewed orphan soft-recycle for former library files and exact historical torrent sources
 * with a final, import/seed-bound retirement proof in explicitly writable managed download roots.
 * Unknown files and untyped import-source claims stay in Restore/Rebuild review.
 */
export class OrphanRemediationService {
  // Lookup hints only: every use rereads the exact claim and re-proves live authority and identity.
  // Opaque public IDs and persisted plans remain unchanged; memory is bounded across list calls.
  readonly #claimHints = new Map<string, string>();

  constructor(
    private readonly db: Db,
    private readonly roots: () => RegisteredRoot[],
    private readonly ownership: OwnershipGraph,
    private readonly recycler: Recycler,
    private readonly authorizeApply: (
      actorId?: string | null,
      domain?: string | null
    ) => Promise<void>
  ) {}

  private inactiveClaims() {
    return this.db
      .selectFrom("ownership_claims as claim")
      .innerJoin("physical_files as physical", "physical.id", "claim.physical_file_id")
      .select([
        "claim.id as claimId",
        "claim.owner_kind as ownerKind",
        "claim.physical_file_id as physicalFileId",
        "claim.path as claimPath",
        "claim.removed_at as removedAt",
        "physical.device_id as deviceId",
        "physical.inode as inode",
        "physical.size_bytes as sizeBytes",
        "physical.link_count as linkCount",
        "physical.last_seen_at as lastSeenAt",
      ])
      .where("claim.owner_kind", "in", ["library", "torrent"])
      .where("claim.active", "=", 0);
  }

  private remember(item: EvaluatedOrphan): void {
    this.#claimHints.set(item.id, item.claimId);
    if (this.#claimHints.size > MAX_SCAN_ROWS) {
      const oldest = this.#claimHints.keys().next().value;
      if (oldest !== undefined) this.#claimHints.delete(oldest);
    }
  }

  async candidates(requestedLimit = 100): Promise<OrphanCandidateReport> {
    const limit = Math.min(Math.max(Math.trunc(requestedLimit) || 100, 1), MAX_CANDIDATES);
    const rows = await this.inactiveClaims()
      .orderBy("claim.removed_at", "desc")
      .orderBy("claim.id")
      .limit(MAX_SCAN_ROWS + 1)
      .execute();

    const roots = this.libraryRoots();
    const unique = new Set<string>();
    const evaluated: EvaluatedOrphan[] = [];
    const scanRows = rows.slice(0, MAX_SCAN_ROWS);

    for (const row of scanRows) {
      const key =
        row.ownerKind + "\u0000" + row.physicalFileId + "\u0000" + path.resolve(row.claimPath);
      if (unique.has(key)) continue;
      unique.add(key);
      const item = await this.evaluate(
        {
          claimId: row.claimId,
          ownerKind: row.ownerKind,
          physicalFileId: row.physicalFileId,
          path: row.claimPath,
          expected: {
            deviceId: row.deviceId,
            inode: row.inode,
            sizeBytes: Number(row.sizeBytes),
            linkCount: row.linkCount,
            mtime: "",
          },
          lastSeenAt: row.lastSeenAt,
        },
        roots
      );
      if (item) evaluated.push(item);
    }

    evaluated.sort(
      (left, right) =>
        left.contained.root.id.localeCompare(right.contained.root.id) ||
        left.contained.relativePath.localeCompare(right.contained.relativePath) ||
        left.id.localeCompare(right.id)
    );
    const selected = evaluated.slice(0, limit);
    for (const item of selected) this.remember(item);
    return {
      candidates: selected.map((item) => this.view(item)),
      truncated: rows.length > MAX_SCAN_ROWS || evaluated.length > limit,
      scannedClaims: scanRows.length,
    };
  }

  async preview(candidateId: string): Promise<OrphanPreview> {
    const candidate = await this.requireCandidate(candidateId);
    if (candidate.blockers.length > 0) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.current_ownership_root_or_hardlink_b072a9cb7a"),
        409
      );
    }
    const snapshot = await sourceContentSnapshot(candidate.path);
    if (!sourceMatchesStat(snapshot.identity, candidate.identity)) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.the_orphan_file_identity_changed_afb4a2df47"),
        409
      );
    }
    const predecessor = await this.retryPredecessor(this.db, candidate.id);
    const evidenceToken = tokenFor({
      candidateId: candidate.id,
      rootId: candidate.contained.root.id,
      relativePath: candidate.contained.relativePath,
      physicalFileId: candidate.physicalFileId,
      identity: candidate.identity,
      sha256: snapshot.sha256,
      ...(predecessor ? { retryRevision: predecessor.revision } : {}),
      ...(candidate.authorityHash ? { authorityHash: candidate.authorityHash } : {}),
    });
    return {
      ...this.view(candidate),
      status: "ready",
      sha256: snapshot.sha256,
      evidenceToken,
    };
  }

  /** Resolve privacy through server-owned evidence, including an idempotent completed plan. */
  async domainForAccess(candidateId: string, evidenceToken?: string): Promise<string | null> {
    if (evidenceToken) {
      const id = deterministicPlanId(candidateId, evidenceToken);
      const row = await this.db
        .selectFrom("import_plans")
        .select("plan")
        .where("id", "=", id)
        .executeTakeFirst();
      if (row) return this.parsePlan(row.plan, id).domain;
    }
    return (await this.requireCandidate(candidateId)).domain;
  }

  async apply(input: {
    candidateId: string;
    evidenceToken: string;
    actorId: string | null;
    correlationId: string | null;
  }): Promise<OrphanApplyResult> {
    // Observe/Safe mode must fail before even creating or resuming a destructive plan.
    await this.authorizeApply(input.actorId);

    // A network retry after a successful recycle cannot rediscover the source path. Address the
    // durable plan by the exact reviewed candidate+token first so completion/recovery is idempotent.
    const existingPlanId = deterministicPlanId(input.candidateId, input.evidenceToken);
    const existing = await this.db
      .selectFrom("import_plans")
      .select("plan")
      .where("id", "=", existingPlanId)
      .executeTakeFirst();
    if (existing) {
      return this.execute(
        this.parsePlan(existing.plan, existingPlanId),
        input.actorId,
        input.correlationId
      );
    }

    const reviewed = await this.preview(input.candidateId);
    if (reviewed.evidenceToken !== input.evidenceToken) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.the_reviewed_orphan_evidence_changed_96d1d178b3"),
        409
      );
    }
    const candidate = await this.requireCandidate(input.candidateId);
    const plan = await this.ensurePlan(candidate, reviewed, input.correlationId);
    return this.execute(plan, input.actorId, input.correlationId);
  }

  /** Startup reconciliation never takes over a live source-consuming operation. It only finalizes
   * a move whose source is absent and whose exact durable recycle intent proves the destination. */
  async recoverInterrupted(): Promise<number> {
    let rows: { id: string; plan: string }[];
    try {
      rows = await this.db
        .selectFrom("import_plans")
        .select(["id", "plan"])
        .where("status", "=", "executing")
        .where("correlation_id", "like", `${CORRELATION_PREFIX}:%`)
        .execute();
    } catch {
      // Startup reconciliation is best-effort. A transient DB read must not claim completion.
      return 0;
    }
    let recovered = 0;
    for (const row of rows) {
      try {
        const plan = this.parsePlan(row.plan, row.id);
        const live = await lstatSourceIdentity(plan.absolutePath).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return null;
            throw error;
          }
        );
        if (live) continue;
        const receipt = await this.recycleEvidence(plan);
        if (!receipt) continue;
        const operation = await this.db
          .selectFrom("file_operations")
          .select("id")
          .where("plan_id", "=", plan.id)
          .where("step_index", "=", 0)
          .executeTakeFirst();
        if (!operation) continue;
        await this.finish(plan, operation.id, receipt.id, null, null);
        recovered++;
      } catch {
        // An inaccessible or inconsistent candidate remains executing for later retry/review.
      }
    }
    return recovered;
  }

  private async evaluate(
    input: {
      claimId: string;
      ownerKind: string;
      physicalFileId: string;
      path: string;
      expected: StatIdentity;
      lastSeenAt: string;
    },
    roots: RegisteredRoot[]
  ): Promise<EvaluatedOrphan | null> {
    const contained = await containPath(input.path, roots).catch(() => null);
    if (!contained) return null;
    const retired =
      input.ownerKind === "torrent" ? await retiredTorrentSource(this.db, input.claimId) : null;
    if (
      input.ownerKind === "torrent" &&
      (!retired || contained.root.kind !== "downloads" || !contained.root.writable)
    )
      return null;
    if (input.ownerKind !== "torrent" && contained.root.kind !== "library") return null;

    const [source, currentIdentity] = await Promise.all([
      lstatSourceIdentity(input.path).catch(() => null),
      statIdentity(input.path).catch(() => null),
    ]);
    if (!source || !currentIdentity || source.type !== "file") return null;

    const blockers: string[] = [];
    if (
      source.deviceId !== input.expected.deviceId ||
      source.inode !== input.expected.inode ||
      source.sizeBytes !== input.expected.sizeBytes ||
      currentIdentity.deviceId !== input.expected.deviceId ||
      currentIdentity.inode !== input.expected.inode ||
      currentIdentity.sizeBytes !== input.expected.sizeBytes
    ) {
      blockers.push("physical-identity-drift");
    }
    if (currentIdentity.linkCount !== 1 || input.expected.linkCount !== 1) {
      blockers.push("unreviewed-hardlink-owners");
    }
    if (!contained.root.writable) blockers.push("library-root-read-only");

    const [activeClaim, fileAsset, activeTorrent] = await Promise.all([
      this.db
        .selectFrom("ownership_claims")
        .select("id")
        .where("physical_file_id", "=", input.physicalFileId)
        .where("active", "=", 1)
        .executeTakeFirst(),
      this.db
        .selectFrom("file_assets")
        .select("id")
        .where((eb) =>
          eb.or([
            eb("path", "=", input.path),
            eb.and([
              eb("device_id", "=", currentIdentity.deviceId),
              eb("inode", "=", currentIdentity.inode),
            ]),
          ])
        )
        .executeTakeFirst(),
      this.db
        .selectFrom("torrent_content as content")
        .innerJoin("owned_torrents as torrent", "torrent.id", "content.torrent_id")
        .select("content.id")
        .where("content.missing", "=", 0)
        .where("torrent.missing", "=", 0)
        .$if(!!retired, (qb) => qb.where("torrent.id", "!=", retired!.torrentId))
        .where((eb) =>
          eb.or([
            eb("content.physical_file_id", "=", input.physicalFileId),
            eb("content.abs_path", "=", input.path),
          ])
        )
        .executeTakeFirst(),
    ]);
    if (activeClaim) blockers.push("active-owner-present");
    if (fileAsset) blockers.push("canonical-file-reference-present");
    if (activeTorrent) blockers.push("active-torrent-reference-present");

    const identity: StatIdentity = {
      ...currentIdentity,
      // The physical table does not persist mtime; current mtime is deliberately included in the
      // opaque candidate fence so an in-place rewrite invalidates review.
      mtime: currentIdentity.mtime,
    };
    const id = stableCandidateId({
      physicalFileId: input.physicalFileId,
      rootId: contained.root.id,
      relativePath: contained.relativePath,
      identity,
      ...(retired ? { authorityHash: retired.authorityHash } : {}),
    });
    return {
      id,
      claimId: input.claimId,
      physicalFileId: input.physicalFileId,
      path: input.path,
      contained,
      identity,
      lastSeenAt: input.lastSeenAt,
      blockers: [...new Set(blockers)].sort(),
      domain: retired ? retired.domain : (contained.root.domain ?? null),
      ...(retired ? { authorityHash: retired.authorityHash } : {}),
    };
  }

  private async requireCandidate(candidateId: string): Promise<EvaluatedOrphan> {
    if (!this.#claimHints.has(candidateId)) await this.candidates(MAX_CANDIDATES);
    const claimId = this.#claimHints.get(candidateId);
    if (!claimId) {
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.the_reviewed_orphan_candidate_is_90d31d56df"),
        404
      );
    }

    // A hint does not grant authority or retain a stale path: reread that inactive claim and
    // its physical evidence, then run every filesystem/ownership/retirement fence afresh.
    const row = await this.inactiveClaims().where("claim.id", "=", claimId).executeTakeFirst();
    if (row) {
      const evaluated = await this.evaluate(
        {
          claimId: row.claimId,
          ownerKind: row.ownerKind,
          physicalFileId: row.physicalFileId,
          path: row.claimPath,
          expected: {
            deviceId: row.deviceId,
            inode: row.inode,
            sizeBytes: Number(row.sizeBytes),
            linkCount: row.linkCount,
            mtime: "",
          },
          lastSeenAt: row.lastSeenAt,
        },
        this.libraryRoots()
      );
      if (evaluated?.id === candidateId) return evaluated;
    }
    this.#claimHints.delete(candidateId);
    throw new AppError(
      ErrorCode.NOT_FOUND,
      applicationMessage("apiMessage.the_reviewed_orphan_candidate_is_90d31d56df"),
      404
    );
  }

  private view(item: EvaluatedOrphan): OrphanCandidateView {
    return {
      id: item.id,
      rootId: item.contained.root.id,
      domain: item.domain,
      relativePath: item.contained.relativePath,
      sizeBytes: item.identity.sizeBytes,
      lastSeenAt: item.lastSeenAt,
      ready: item.blockers.length === 0,
      blockers: item.blockers,
    };
  }

  private libraryRoots(): RegisteredRoot[] {
    return this.roots().filter(
      (root) => root.kind === "library" || (root.kind === "downloads" && root.writable)
    );
  }

  /** No durable recycle evidence is ever cleared or reused as authority for a new attempt. */
  private async retryPredecessor(db: Db, candidateId: string) {
    const rows = await db
      .selectFrom("import_plans")
      .select(["id", "plan", "status", "created_at", "updated_at", "correlation_id"])
      .where(
        sql<boolean>`correlation_id like ${`${CORRELATION_PREFIX}:${candidateId.replace(/!/g, "!!").replace(/_/g, "!_").replace(/%/g, "!%")}:%`} escape '!'`
      )
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(MAX_REVIEWED_ATTEMPTS + 1)
      .execute();
    if (!rows.length) return null;
    const hold = (): never => {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.the_orphan_recycle_journal_is_82c881008b"),
        409
      );
    };
    if (rows.length > MAX_REVIEWED_ATTEMPTS) hold();
    const row = rows[0]!,
      plan = this.parsePlan(row.plan, row.id),
      ids = rows.map((item) => item.id);
    if (!["needs_review", "failed", "invalidated", "cancelled", "executing"].includes(row.status))
      hold();
    const [intent, receipt, reservation, partial, execution, lease, job, operations] =
      await Promise.all([
        db
          .selectFrom("recycle_intents")
          .select("id")
          .where("id", "in", ids)
          .limit(1)
          .executeTakeFirst(),
        db
          .selectFrom("recycle_items")
          .select("id")
          .where("id", "in", ids)
          .limit(1)
          .executeTakeFirst(),
        db
          .selectFrom("space_reservations")
          .select("id")
          .where("plan_id", "in", ids)
          .where("released_at", "is", null)
          .limit(1)
          .executeTakeFirst(),
        db
          .selectFrom("import_partial_artifacts")
          .select("id")
          .where("plan_id", "in", ids)
          .where("removed_at", "is", null)
          .limit(1)
          .executeTakeFirst(),
        db
          .selectFrom("import_plan_executions")
          .select("plan_id")
          .where("plan_id", "in", ids)
          .where("lease_expires_at", ">", nowIso())
          .limit(1)
          .executeTakeFirst(),
        db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", executionKey(row.id))
          .executeTakeFirst(),
        db
          .selectFrom("jobs")
          .select("id")
          .where("status", "in", ["queued", "running"])
          .where((eb) =>
            eb.or([
              eb("resource_ref", "in", [
                ...ids,
                `orphan:${candidateId}`,
                ...ids.map((id) => `import-plan:${id}`),
              ]),
              eb("correlation_id", "in", [...ids, ...rows.map((item) => item.correlation_id)]),
            ])
          )
          .limit(1)
          .executeTakeFirst(),
        db
          .selectFrom("file_operations")
          .select(["id", "state", "target_path", "attempt", "expected"])
          .where("plan_id", "=", row.id)
          .orderBy("step_index")
          .limit(2)
          .execute(),
      ]);
    if (
      intent ||
      receipt ||
      reservation ||
      partial ||
      execution ||
      job ||
      operations.length !== 1 ||
      operations[0]!.state === "done" ||
      operations[0]!.target_path !== null
    )
      hold();
    const parsedLease = lease?.value.match(/^(orphan-executor-[a-f0-9-]{36})\|(.+)$/);
    if (
      lease &&
      (!parsedLease ||
        !Number.isFinite(Date.parse(parsedLease[2]!)) ||
        Date.parse(parsedLease[2]!) > Date.now())
    )
      hold();
    // Legacy HTTP executions never recorded a lease, so their absence cannot prove a dead owner.
    if (row.status === "executing" && !parsedLease) hold();
    return {
      id: row.id,
      createdAt: plan.createdAt,
      revision: proofDigest({
        id: row.id,
        status: row.status,
        updatedAt: row.updated_at,
        lease: lease?.value ?? null,
        operations,
      }),
    };
  }

  private async assertExecution(plan: OrphanRecyclePlan, owner: string) {
    const [lease, row] = await Promise.all([
      this.db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", executionKey(plan.id))
        .executeTakeFirst(),
      this.db
        .selectFrom("import_plans")
        .select("status")
        .where("id", "=", plan.id)
        .executeTakeFirst(),
    ]);
    const parts = lease?.value.split("|"),
      expiresAt = Date.parse(parts?.[1] ?? "");
    if (
      row?.status !== "executing" ||
      parts?.[0] !== owner ||
      !Number.isFinite(expiresAt) ||
      expiresAt <= Date.now()
    )
      throw new Error("Orphan execution ownership is no longer active");
  }

  private async ensurePlan(
    candidate: EvaluatedOrphan,
    reviewed: OrphanPreview,
    correlationId: string | null
  ): Promise<OrphanRecyclePlan> {
    const planId = deterministicPlanId(candidate.id, reviewed.evidenceToken);
    const existing = await this.db
      .selectFrom("import_plans")
      .select("plan")
      .where("id", "=", planId)
      .executeTakeFirst();
    if (existing) return this.parsePlan(existing.plan, planId);

    const predecessor = await this.retryPredecessor(this.db, candidate.id);
    const createdAt = predecessor
      ? new Date(Math.max(Date.now(), Date.parse(predecessor.createdAt) + 1)).toISOString()
      : nowIso();
    const plan: OrphanRecyclePlan = {
      kind: "integrity-orphan-recycle",
      version: 1,
      id: planId,
      candidateId: candidate.id,
      evidenceToken: reviewed.evidenceToken,
      rootId: candidate.contained.root.id,
      domain: candidate.domain,
      relativePath: candidate.contained.relativePath,
      absolutePath: candidate.path,
      ...(candidate.authorityHash ? { authorityHash: candidate.authorityHash } : {}),
      physicalFileId: candidate.physicalFileId,
      identity: candidate.identity,
      sha256: reviewed.sha256,
      sizeBytes: candidate.identity.sizeBytes,
      createdAt,
      ...(predecessor ? { supersedesPlanId: predecessor.id } : {}),
    };
    const expected: OrphanOperationExpected = {
      candidateId: candidate.id,
      evidenceToken: reviewed.evidenceToken,
      physicalFileId: candidate.physicalFileId,
      rootId: candidate.contained.root.id,
      identity: candidate.identity,
      sha256: reviewed.sha256,
    };

    try {
      await this.db.transaction().execute(async (trx) => {
        if (predecessor)
          await trx
            .updateTable("import_plans")
            .set({ updated_at: sql.ref("updated_at") })
            .where("id", "=", predecessor.id)
            .execute();
        const current = await this.retryPredecessor(trx, candidate.id);
        const token = tokenFor({
          candidateId: candidate.id,
          rootId: candidate.contained.root.id,
          relativePath: candidate.contained.relativePath,
          physicalFileId: candidate.physicalFileId,
          identity: candidate.identity,
          sha256: reviewed.sha256,
          ...(candidate.authorityHash ? { authorityHash: candidate.authorityHash } : {}),
          ...(current ? { retryRevision: current.revision } : {}),
        });
        if (token !== reviewed.evidenceToken || current?.id !== predecessor?.id)
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.the_reviewed_orphan_evidence_changed_96d1d178b3"),
            409
          );
        if (predecessor)
          await trx
            .updateTable("import_plans")
            .set({ status: "invalidated", updated_at: nowIso() })
            .where("id", "=", predecessor.id)
            .execute();
        if (plan.domain === "adult") await registerPrivacyCorrelation(trx, plan.id, "adult");
        await trx
          .insertInto("import_plans")
          .values({
            id: plan.id,
            status: "planned",
            plan: JSON.stringify(plan),
            correlation_id: `${CORRELATION_PREFIX}:${candidate.id}:${correlationId ?? "none"}`,
            created_at: createdAt,
            updated_at: createdAt,
            completed_at: null,
            error: null,
            op_count: 1,
          })
          .execute();
        await trx
          .insertInto("file_operations")
          .values({
            id: randomUUID(),
            plan_id: plan.id,
            step_index: 0,
            kind: "recycle",
            source_path: candidate.path,
            target_path: null,
            expected: JSON.stringify(expected),
            state: "pending",
            attempt: 0,
            started_at: null,
            finished_at: null,
            error: null,
          })
          .execute();
      });
      return plan;
    } catch (error) {
      const raced = await this.db
        .selectFrom("import_plans")
        .select("plan")
        .where("id", "=", plan.id)
        .executeTakeFirst();
      if (raced) return this.parsePlan(raced.plan, plan.id);
      throw error;
    }
  }

  private async execute(
    plan: OrphanRecyclePlan,
    actorId: string | null,
    correlationId: string | null
  ): Promise<OrphanApplyResult> {
    await this.authorizeApply(actorId, plan.domain);
    if (plan.domain === "adult")
      await this.db
        .transaction()
        .execute((trx) => registerPrivacyCorrelation(trx, plan.id, "adult"));
    const row = await this.db
      .selectFrom("import_plans")
      .select(["status", "error"])
      .where("id", "=", plan.id)
      .executeTakeFirstOrThrow();

    if (row.status === "completed") {
      const recycle = await this.recycleEvidence(plan);
      return this.result("already-recycled", plan, recycle?.id ?? null, null);
    }
    if (["needs_review", "failed", "invalidated", "cancelled"].includes(row.status)) {
      return this.result("needs-review", plan, null, row.error ?? "orphan plan requires review");
    }
    // A running executor may be between its last proof and the filesystem move. A second caller
    // must never perform that move or interpret a transient missing source as its own completion.
    const owner = `orphan-executor-${randomUUID()}`;
    const claimed = await this.db.transaction().execute(async (trx) => {
      const result = await trx
        .updateTable("import_plans")
        .set({ status: "executing", updated_at: nowIso(), error: null })
        .where("id", "=", plan.id)
        .where("status", "=", "planned")
        .executeTakeFirst();
      if (Number(result.numUpdatedRows) === 1)
        await trx
          .insertInto("app_settings")
          .values({
            key: executionKey(plan.id),
            value: `${owner}|${new Date(Date.now() + ORPHAN_LEASE_MS).toISOString()}`,
            updated_at: nowIso(),
          })
          .execute();
      return result;
    });
    if (Number(claimed.numUpdatedRows) !== 1) {
      const latest = await this.db
        .selectFrom("import_plans")
        .select("status")
        .where("id", "=", plan.id)
        .executeTakeFirstOrThrow();
      if (latest.status === "completed") {
        const recycle = await this.recycleEvidence(plan);
        return this.result("already-recycled", plan, recycle?.id ?? null, null);
      }
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.this_orphan_recycle_is_already_f9011c0720"),
        409
      );
    }

    const heartbeat = setInterval(() => {
      void this.db
        .updateTable("app_settings")
        .set({
          value: `${owner}|${new Date(Date.now() + ORPHAN_LEASE_MS).toISOString()}`,
          updated_at: nowIso(),
        })
        .where("key", "=", executionKey(plan.id))
        .where("value", "like", `${owner}|%`)
        .where("value", ">", `${owner}|${nowIso()}`)
        .execute()
        .catch(() => undefined);
    }, ORPHAN_LEASE_MS / 3);
    try {
      return await this.executeClaimed(plan, owner, actorId, correlationId);
    } finally {
      clearInterval(heartbeat);
      await this.db
        .updateTable("app_settings")
        .set({ value: `${owner}|${nowIso()}`, updated_at: nowIso() })
        .where("key", "=", executionKey(plan.id))
        .where("value", "like", `${owner}|%`)
        .execute();
    }
  }

  private async executeClaimed(
    plan: OrphanRecyclePlan,
    owner: string,
    actorId: string | null,
    correlationId: string | null
  ): Promise<OrphanApplyResult> {
    await this.assertExecution(plan, owner);
    const operation = await this.db
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", plan.id)
      .where("step_index", "=", 0)
      .executeTakeFirstOrThrow();

    const live = await lstatSourceIdentity(plan.absolutePath).catch(() => null);
    if (!live) {
      const recycle = await this.recycleEvidence(plan);
      if (!recycle)
        return this.review(plan, operation.id, "source missing without matching recycle evidence");
      await this.finish(plan, operation.id, recycle.id, actorId, correlationId);
      return this.result("already-recycled", plan, recycle.id, null);
    }
    if (!sourceMatchesStat(live, plan.identity)) {
      return this.review(plan, operation.id, "source identity changed after orphan review");
    }

    const current = await this.requireCandidate(plan.candidateId).catch(() => null);
    if (
      !current ||
      current.blockers.length > 0 ||
      !sameIdentity(current.identity, plan.identity) ||
      current.authorityHash !== plan.authorityHash
    ) {
      return this.review(
        plan,
        operation.id,
        "ownership, root or source evidence changed after orphan review"
      );
    }
    const digest = await sourceContentSnapshot(plan.absolutePath, live);
    if (digest.sha256 !== plan.sha256) {
      return this.review(plan, operation.id, "source content changed after orphan review");
    }

    await this.db
      .updateTable("file_operations")
      .set({
        state: "in_progress",
        attempt: operation.attempt + 1,
        started_at: operation.started_at ?? nowIso(),
        error: null,
      })
      .where("id", "=", operation.id)
      .execute();
    try {
      if (!this.recycler.recycleFileReviewedFenced)
        throw new Error("Reviewed orphan recycling requires a final authority fence");
      await this.recycler.recycleFileReviewedFenced(
        plan.absolutePath,
        CORRELATION_PREFIX,
        {
          privacyScope: plan.domain === "adult" ? "adult" : "public",
          intentId: plan.id,
          expectedSource: {
            deviceId: plan.identity.deviceId,
            inode: plan.identity.inode,
            type: "file",
            sizeBytes: plan.identity.sizeBytes,
            linkCount: plan.identity.linkCount,
          },
          expectedMtime: plan.identity.mtime,
          sha256: plan.sha256,
        },
        async () => {
          await this.assertExecution(plan, owner);
          await this.authorizeApply(actorId, plan.domain);
          const final = await this.requireCandidate(plan.candidateId);
          if (
            final.blockers.length ||
            !sameIdentity(final.identity, plan.identity) ||
            final.authorityHash !== plan.authorityHash
          )
            throw new AppError(
              ErrorCode.CONFLICT,
              applicationMessage("apiMessage.the_reviewed_orphan_evidence_changed_043ad90c80"),
              409
            );
          await this.assertExecution(plan, owner);
        }
      );
    } catch (error) {
      const recovered = await this.recycleEvidence(plan);
      if (!recovered) {
        return this.review(
          plan,
          operation.id,
          error instanceof Error ? error.message : "orphan recycle failed"
        );
      }
    }
    const recycle = await this.recycleEvidence(plan);
    if (!recycle) {
      return this.review(plan, operation.id, "recycle completed without matching durable evidence");
    }
    await this.finish(plan, operation.id, recycle.id, actorId, correlationId);
    return this.result("recycled", plan, recycle.id, null);
  }

  private async recycleEvidence(plan: OrphanRecyclePlan) {
    await this.recycler.recoverIntent?.(plan.id);
    const rows = await this.db
      .selectFrom("recycle_items")
      .selectAll()
      .where("id", "=", plan.id)
      .where("restored_at", "is", null)
      .where("purged_at", "is", null)
      .orderBy("deleted_at", "desc")
      .execute();
    for (const row of rows) {
      const snapshot = await sourceContentSnapshot(row.recycle_path).catch(() => null);
      if (
        snapshot &&
        snapshot.sha256 === plan.sha256 &&
        snapshot.identity.sizeBytes === plan.sizeBytes
      ) {
        return row;
      }
    }
    return null;
  }

  private async finish(
    plan: OrphanRecyclePlan,
    operationId: string,
    recycleItemId: string,
    actorId: string | null,
    correlationId: string | null
  ): Promise<void> {
    const finishedAt = nowIso();
    await this.db.transaction().execute(async (trx) => {
      if (plan.domain === "adult") await registerPrivacyCorrelation(trx, plan.id, "adult");
      const updated = await trx
        .updateTable("import_plans")
        .set({
          status: "completed",
          updated_at: finishedAt,
          completed_at: finishedAt,
          error: null,
        })
        .where("id", "=", plan.id)
        .where("status", "=", "executing")
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows) !== 1) return;
      await trx
        .updateTable("file_operations")
        .set({ state: "done", finished_at: finishedAt, error: null })
        .where("id", "=", operationId)
        .execute();
      await trx
        .insertInto("events")
        .values({
          id: randomUUID(),
          type: "integrity.orphan.recycled",
          occurred_at: finishedAt,
          correlation_id: plan.domain === "adult" ? plan.id : correlationId,
          resource_ref: `orphan:${plan.candidateId}`,
          job_id: null,
          payload: JSON.stringify({
            version: 1,
            planId: plan.id,
            candidateId: plan.candidateId,
            rootId: plan.rootId,
            domain: plan.domain,
            relativePath: plan.relativePath,
            physicalFileId: plan.physicalFileId,
            sizeBytes: plan.sizeBytes,
            sha256: plan.sha256,
            recycleItemId,
            actorUserId: actorId,
            mediaBytesHardDeleted: false,
          }),
        })
        .execute();
    });
  }

  private async review(
    plan: OrphanRecyclePlan,
    operationId: string,
    reason: string
  ): Promise<OrphanApplyResult> {
    const sanitized = "Orphan recycling stopped because current evidence no longer matches review.";
    const now = nowIso();
    await this.db.transaction().execute(async (trx) => {
      const updated = await trx
        .updateTable("import_plans")
        .set({ status: "needs_review", updated_at: now, error: sanitized })
        .where("id", "=", plan.id)
        .where("status", "=", "executing")
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows) !== 1) return;
      await trx
        .updateTable("file_operations")
        .set({ state: "needs_review", finished_at: now, error: sanitized })
        .where("id", "=", operationId)
        .execute();
    });
    void reason;
    return this.result("needs-review", plan, null, sanitized);
  }

  private result(
    status: OrphanApplyResult["status"],
    plan: OrphanRecyclePlan,
    recycleItemId: string | null,
    reason: string | null
  ): OrphanApplyResult {
    return {
      status,
      candidateId: plan.candidateId,
      planId: plan.id,
      recycleItemId,
      sizeBytes: plan.sizeBytes,
      mediaBytesHardDeleted: false,
      reason,
    };
  }

  private parsePlan(raw: string, id: string): OrphanRecyclePlan {
    try {
      const plan = JSON.parse(raw) as Partial<OrphanRecyclePlan>;
      if (
        plan.kind === "integrity-orphan-recycle" &&
        plan.version === 1 &&
        plan.id === id &&
        typeof plan.candidateId === "string" &&
        typeof plan.absolutePath === "string" &&
        typeof plan.sha256 === "string"
      ) {
        return plan as OrphanRecyclePlan;
      }
    } catch {
      // Stored host paths remain private on every parsing failure.
    }
    throw new AppError(
      ErrorCode.CONFLICT,
      applicationMessage("apiMessage.the_orphan_recycle_journal_is_82c881008b"),
      409
    );
  }
}
