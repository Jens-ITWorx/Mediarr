import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db, type IntegrityDuplicatePlanStatus } from "@mediarr/database";
import {
  approveDuplicateRepairPlan,
  buildDuplicateClusters,
  createDuplicateRepairPlan,
  isDurableMediaIntegrityEvidence,
  isMediaIntegrityEvidenceFresh,
  mediaIntegritySourceSnapshot,
  revalidateDuplicateRepairPlan,
  type DuplicateCandidate,
  type DuplicateCluster,
  type DuplicateClusterResult,
  type DuplicateRepairPlan,
  type DuplicateRepairRevalidation,
  type OwnerRef,
} from "@mediarr/storage";
import { containPath, isWithin, type RegisteredRoot } from "@mediarr/workbench";
import { privateDuplicateRootPath, recordDuplicatePrivacy } from "./integrityDuplicatePrivacy.js";

const MAX_INPUT_ASSETS = 5_000;
const MAX_CLUSTER_VIEWS = 50;
const MAX_CLUSTER_SIZE = 100;

type PlanStatus = IntegrityDuplicatePlanStatus;

interface AssetEvidenceRow {
  assetId: string;
  assetPath: string;
  mediaInfo: string | null;
  claimPath: string;
  physicalFileId: string;
  physicalDeviceId: string;
  physicalInode: string;
  physicalSizeBytes: number;
  physicalLinkCount: number;
}

interface StoredPlanRow {
  id: string;
  status: PlanStatus;
  plan_hash: string;
  plan: string;
  created_at: string;
  updated_at: string;
  reviewed_at: string | null;
  last_revalidated_at: string | null;
  revalidation: string | null;
}

interface ParsedEvidence {
  candidate: Omit<DuplicateCandidate, "assetId" | "path" | "physicalFileId" | "owners">;
  durable: unknown;
}

interface SafeLocation {
  rootId: string;
  domain: string | null;
  relativePath: string;
}

export interface IntegrityDuplicateClusterView {
  id: string;
  candidateCount: number;
  distinctPhysicalFiles: number;
  audioCodec: string;
  minDurationSeconds: number;
  maxDurationSeconds: number;
  durationSpreadSeconds: number;
  ownerKinds: string[];
  truncated: boolean;
  candidates: Array<{
    assetId: string;
    rootId: string;
    domain: string | null;
    relativePath: string;
    sizeBytes: number;
    ownerKinds: string[];
  }>;
}

export interface IntegrityDuplicatePlanView {
  id: string;
  status: PlanStatus;
  createdAt: string;
  reviewedAt: string | null;
  lastRevalidatedAt: string | null;
  clusterId: string;
  canonicalAssetId: string;
  actions: Array<{
    assetId: string;
    rootId: string | null;
    domain: string | null;
    relativePath: string | null;
    locationAvailable: boolean;
    kind: "retain" | "review-for-recycle" | "preserve-hardlink-alias" | "preserve-variant";
    reason: string;
    sizeBytes: number;
    ownerKinds: string[];
  }>;
  revalidation: {
    status: "review-required" | "stale" | "ready-for-journal";
    readyForJournal: boolean;
    checkedAt: string;
    mismatches: Array<{ assetId: string; fields: string[] }>;
  } | null;
  explanation: string[];
}

interface RecordedEvidence {
  result: DuplicateClusterResult;
  candidateCount: number;
  truncatedInput: boolean;
}

/**
 * The generic storage duplicate core is intentionally proof/planning-only. This service joins it to
 * current Mediarr evidence while keeping source paths and fingerprints server-side. A future executor
 * must be a separate, journaled capability; this service never opens a write primitive.
 */
export class IntegrityDuplicatePlanService {
  constructor(
    private readonly db: Db,
    private readonly registeredRoots: () => RegisteredRoot[],
    private readonly excludeAdult = false,
    private readonly authorizeEvidence: (evidence: unknown) => Promise<void> = async () => {}
  ) {}

  /** Server-only current pair reader. It grants no identity, ownership or filesystem authority. */
  async assessmentPair(
    assetIds: readonly [string, string],
    requireDiscovery = true
  ): Promise<{
    evidence: [DuplicateCandidate, DuplicateCandidate];
    candidates: [
      IntegrityDuplicateClusterView["candidates"][number],
      IntegrityDuplicateClusterView["candidates"][number],
    ];
  } | null> {
    if (assetIds[0] === assetIds[1]) return null;
    if (requireDiscovery) {
      const recorded = await this.#recordedEvidence();
      if (recorded.truncatedInput) return null;
      const cluster = recorded.result.clusters.find(
        (c) =>
          !c.truncated &&
          assetIds.every((id) => c.candidates.some((candidate) => candidate.assetId === id))
      );
      if (!cluster) return null;
    }
    const current = await Promise.all(assetIds.map((id) => this.#currentCandidate(id)));
    const [left, right] = current;
    if (!left || !right) return null;
    const refreshed = buildDuplicateClusters([left, right]).clusters[0];
    if (!refreshed || refreshed.truncated) return null;
    const view = this.#clusterView(refreshed);
    const a = view.candidates.find((candidate) => candidate.assetId === assetIds[0]);
    const b = view.candidates.find((candidate) => candidate.assetId === assetIds[1]);
    return a && b ? { evidence: [left, right], candidates: [a, b] } : null;
  }

  async list(): Promise<{
    clusters: IntegrityDuplicateClusterView[];
    clusterCount: number;
    clustersTruncated: boolean;
    candidateCount: number;
    excludedCandidateCount: number;
    truncatedInput: boolean;
  }> {
    const recorded = await this.#recordedEvidence();
    const clusters = recorded.result.clusters.slice(0, MAX_CLUSTER_VIEWS);
    const result = {
      clusters: clusters.map((cluster) => this.#clusterView(cluster)),
      clusterCount: recorded.result.clusters.length,
      clustersTruncated: recorded.result.clusters.length > MAX_CLUSTER_VIEWS,
      candidateCount: recorded.candidateCount,
      excludedCandidateCount: recorded.result.excluded.length,
      truncatedInput: recorded.truncatedInput,
    };
    await this.authorizeEvidence(result);
    return result;
  }

  async create(input: {
    clusterId: string;
    canonicalAssetId: string;
    actorId: string;
  }): Promise<IntegrityDuplicatePlanView> {
    const recorded = await this.#recordedEvidence();
    if (recorded.truncatedInput) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.duplicate_evidence_reached_its_safety_10101a7b69"),
        409
      );
    }
    const selected = recorded.result.clusters.find((cluster) => cluster.id === input.clusterId);
    if (!selected) {
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.the_selected_duplicate_evidence_is_116c8e2868"),
        404
      );
    }
    if (selected.truncated) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.a_truncated_duplicate_group_cannot_a7440492f0"),
        409
      );
    }

    const liveCandidates = await Promise.all(
      selected.candidates.map((candidate) => this.#currentCandidate(candidate.assetId))
    );
    if (liveCandidates.some((candidate) => candidate === null)) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.duplicate_evidence_changed_or_cannot_120a8c94d6"),
        409
      );
    }
    const liveResult = buildDuplicateClusters(liveCandidates as DuplicateCandidate[], {
      maxCandidates: MAX_INPUT_ASSETS,
      maxClusterSize: MAX_CLUSTER_SIZE,
    });
    const liveCluster = liveResult.clusters.find((cluster) => cluster.id === selected.id);
    if (!liveCluster || liveCluster.truncated) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.the_selected_duplicate_evidence_no_289c24b5da"),
        409
      );
    }

    const createdAt = nowIso();
    let plan: DuplicateRepairPlan;
    try {
      plan = createDuplicateRepairPlan(
        liveCluster,
        input.canonicalAssetId,
        () => new Date(createdAt)
      );
    } catch {
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.choose_a_canonical_asset_from_63bc066ebc"),
        400
      );
    }
    const id = randomUUID();
    const serialized = JSON.stringify(plan);
    await this.authorizeEvidence(plan);
    await this.auditWrite(id, plan, (exec) =>
      exec
        .insertInto("integrity_duplicate_plans")
        .values({
          id,
          status: "review_required",
          plan_hash: planHash(serialized),
          plan: serialized,
          created_by: input.actorId,
          created_at: createdAt,
          updated_at: createdAt,
          reviewed_by: null,
          reviewed_at: null,
          last_revalidated_at: null,
          revalidation: null,
        })
        .execute()
    );
    return this.#view(await this.#requirePlan(id));
  }

  async get(id: string): Promise<IntegrityDuplicatePlanView> {
    return this.#view(await this.#requirePlan(id));
  }

  async listPlans(limit = 25): Promise<{ plans: IntegrityDuplicatePlanView[] }> {
    const rows = await this.db
      .selectFrom("integrity_duplicate_plans")
      .select([
        "id",
        "status",
        "plan_hash",
        "plan",
        "created_at",
        "updated_at",
        "reviewed_at",
        "last_revalidated_at",
        "revalidation",
      ])
      .orderBy("updated_at", "desc")
      .orderBy("id", "desc")
      .limit(Math.min(Math.max(limit, 1), 50))
      .execute();
    const plans: IntegrityDuplicatePlanView[] = [];
    for (const row of rows) {
      try {
        await this.authorizeEvidence(this.#readPlan(row));
        const view = this.#view(row);
        await this.authorizeEvidence(view);
        plans.push(view);
      } catch (error) {
        if (!(error instanceof AppError) || error.statusCode !== 404) throw error;
      }
    }
    await this.authorizeEvidence(plans);
    return { plans };
  }

  async approve(id: string, actorId: string): Promise<IntegrityDuplicatePlanView> {
    const row = await this.#requirePlan(id);
    const plan = this.#readPlan(row);
    if (row.status === "stale") {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.this_review_plan_went_stale_0e67763551"),
        409
      );
    }
    if (plan.review?.status === "approved") {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.this_review_plan_was_already_78fb74bfa3"),
        409
      );
    }

    const current = await this.#revalidate(plan);
    if (current.status === "stale") {
      await this.#persistRevalidation(row, "stale", current);
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.evidence_drifted_before_approval_the_7a38057f2c"),
        409
      );
    }
    const reviewedAt = nowIso();
    const approved = approveDuplicateRepairPlan(plan, { reviewer: actorId, reviewedAt });
    const serialized = JSON.stringify(approved);
    await this.authorizeEvidence(approved);
    const approval = await this.auditWrite(id, approved, (exec) =>
      exec
        .updateTable("integrity_duplicate_plans")
        .set({
          status: "approved",
          plan_hash: planHash(serialized),
          plan: serialized,
          reviewed_by: actorId,
          reviewed_at: reviewedAt,
          last_revalidated_at: current.checkedAt,
          revalidation: JSON.stringify(sanitizeRevalidation(current)),
          updated_at: reviewedAt,
        })
        .where("id", "=", id)
        // A terminal stale transition must win over a delayed approval. It also ensures two
        // administrators cannot overwrite one another's review audit fields.
        .where("status", "=", "review_required")
        .executeTakeFirst()
    );
    if (Number(approval.numUpdatedRows ?? 0) !== 1) {
      const currentRow = await this.#requirePlan(id);
      if (currentRow.status === "stale") {
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.evidence_drifted_before_approval_the_7a38057f2c"),
          409
        );
      }
      if (this.#readPlan(currentRow).review?.status === "approved") {
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.this_review_plan_was_already_78fb74bfa3"),
          409
        );
      }
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.this_review_plan_changed_while_5604aa1318"),
        409
      );
    }
    return this.#view(await this.#requirePlan(id));
  }

  async revalidate(id: string): Promise<IntegrityDuplicatePlanView> {
    const row = await this.#requirePlan(id);
    if (row.status === "stale") return this.#view(row);
    const plan = this.#readPlan(row);
    const result = await this.#revalidate(plan);
    const status: PlanStatus =
      result.status === "stale"
        ? "stale"
        : result.status === "ready-for-journal"
          ? "ready_for_journal"
          : "review_required";
    const persisted = await this.#persistRevalidation(row, status, result);
    // A concurrent terminal stale transition or approval won the state fence. Always project the
    // authoritative durable row instead of returning the losing request's obsolete evidence.
    if (!persisted) return this.#view(await this.#requirePlan(id));
    return this.#view(await this.#requirePlan(id));
  }

  async #recordedEvidence(): Promise<RecordedEvidence> {
    const rows = await this.#assetRows();
    const truncatedInput = rows.length > MAX_INPUT_ASSETS;
    const acceptedRows = rows.slice(0, MAX_INPUT_ASSETS);
    const ownersByPhysical = await this.#ownersByPhysical([
      ...new Set(acceptedRows.map((row) => row.physicalFileId)),
    ]);
    const roots = this.#libraryRoots();
    const variants = await this.#variantsByAsset([
      ...new Set(acceptedRows.map((row) => row.assetId)),
    ]);
    const seenAssets = new Set<string>();
    const ambiguousAssets = new Set<string>();
    for (const row of acceptedRows) {
      if (seenAssets.has(row.assetId)) ambiguousAssets.add(row.assetId);
      seenAssets.add(row.assetId);
    }
    const candidates = acceptedRows.flatMap((row) => {
      if (ambiguousAssets.has(row.assetId) || this.#safeLocation(row.assetPath, roots) === null)
        return [];
      const evidence = parseEvidence(row.mediaInfo);
      if (!evidence || row.claimPath !== row.assetPath) return [];
      const owners = ownersByPhysical.get(row.physicalFileId) ?? [];
      if (owners.length === 0) return [];
      return [
        {
          ...evidence.candidate,
          assetId: row.assetId,
          path: row.assetPath,
          physicalFileId: row.physicalFileId,
          owners,
          ...(variants.has(row.assetId) ? { variants: variants.get(row.assetId)! } : {}),
        },
      ];
    });
    const result = buildDuplicateClusters(candidates, {
      maxCandidates: MAX_INPUT_ASSETS,
      maxClusterSize: MAX_CLUSTER_SIZE,
    });
    return {
      result,
      candidateCount: candidates.length,
      truncatedInput: truncatedInput || result.truncatedInput,
    };
  }

  async #currentCandidate(assetId: string): Promise<DuplicateCandidate | null> {
    const rows = await this.#assetRows(assetId);
    if (rows.length !== 1) return null;
    const row = rows[0]!;
    if (row.claimPath !== row.assetPath) return null;
    const evidence = parseEvidence(row.mediaInfo);
    if (!evidence) return null;
    const owners = await this.#ownersByPhysical([row.physicalFileId]);
    const candidateOwners = owners.get(row.physicalFileId) ?? [];
    if (candidateOwners.length === 0) return null;
    const variants = (await this.#variantsByAsset([row.assetId])).get(row.assetId);

    try {
      const roots = this.#libraryRoots();
      const contained = await containPath(row.assetPath, roots);
      const source = await mediaIntegritySourceSnapshot(contained.realPath);
      const confirmed = await containPath(contained.realPath, roots);
      if (
        contained.root.id !== confirmed.root.id ||
        contained.relativePath !== confirmed.relativePath ||
        row.physicalDeviceId !== source.deviceId ||
        row.physicalInode !== source.inode ||
        row.physicalSizeBytes !== source.sizeBytes ||
        row.physicalLinkCount !== source.linkCount ||
        !isMediaIntegrityEvidenceFresh(evidence.durable, source)
      )
        return null;
      const mtimeMs = Date.parse(source.mtime);
      if (!Number.isFinite(mtimeMs)) return null;
      return {
        ...evidence.candidate,
        assetId: row.assetId,
        path: row.assetPath,
        physicalFileId: row.physicalFileId,
        owners: candidateOwners,
        ...(variants ? { variants } : {}),
        source: {
          deviceId: source.deviceId,
          inode: source.inode,
          sizeBytes: source.sizeBytes,
          mtimeMs,
          quickHash: source.quickHash,
        },
      };
    } catch {
      // Deliberately collapse filesystem/root detail: callers receive an ordinary stale-evidence
      // result, never an unregistered host path or a low-level filesystem exception.
      return null;
    }
  }

  /**
   * Declared variants per asset, as `entity|key`. The most specific layer wins per entity
   * (representation slot/rendition before edition), so HD and UHD of one edition stay distinct.
   */
  async #variantsByAsset(assetIds: string[]): Promise<Map<string, string[]>> {
    const declared = new Map<string, Map<string, { layer: number; keys: Set<string> }>>();
    const add = (assetId: string, entity: string, key: string, layer: number) => {
      const entities = declared.get(assetId) ?? new Map();
      const current = entities.get(entity);
      if (!current || layer < current.layer) entities.set(entity, { layer, keys: new Set([key]) });
      else if (layer === current.layer) current.keys.add(key);
      declared.set(assetId, entities);
    };
    for (const ids of chunks(assetIds, 500)) {
      for (const row of await this.db
        .selectFrom("movie_representation_files as rf")
        .innerJoin("movie_representations as r", "r.id", "rf.representation_id")
        .innerJoin("movie_editions as e", "e.id", "r.edition_id")
        .select([
          "rf.file_asset_id as assetId",
          "e.movie_identity_id as entity",
          "r.slot_key as key",
        ])
        .where("rf.file_asset_id", "in", ids)
        .execute())
        add(row.assetId, `movie:${row.entity}`, `slot:${row.key}`, 1);
      for (const row of await this.db
        .selectFrom("movie_edition_files as mf")
        .innerJoin("movie_editions as e", "e.id", "mf.edition_id")
        .select(["mf.file_asset_id as assetId", "e.movie_identity_id as entity", "e.id as key"])
        .where("mf.file_asset_id", "in", ids)
        .execute())
        add(row.assetId, `movie:${row.entity}`, `edition:${row.key}`, 2);
      for (const row of await this.db
        .selectFrom("episode_representation_files as rf")
        .innerJoin("episode_representations as r", "r.id", "rf.representation_id")
        .select([
          "rf.file_asset_id as assetId",
          "r.episode_identity_id as entity",
          "r.slot_key as key",
        ])
        .where("rf.file_asset_id", "in", ids)
        .execute())
        add(row.assetId, `episode:${row.entity}`, `slot:${row.key}`, 1);
      for (const row of await this.db
        .selectFrom("music_representation_files")
        .select(["file_asset_id as assetId", "track_id as entity", "representation_id as key"])
        .where("file_asset_id", "in", ids)
        .execute())
        add(row.assetId, `track:${row.entity}`, `rendition:${row.key}`, 1);
      for (const row of await this.db
        .selectFrom("edition_format_assets as ef")
        .innerJoin("book_editions as be", "be.id", "ef.edition_id")
        .select([
          "ef.file_asset_id as assetId",
          "be.work_identity_id as entity",
          "ef.edition_id as edition",
          "ef.format as format",
        ])
        .where("ef.file_asset_id", "in", ids)
        .execute())
        add(
          row.assetId,
          `work:${row.entity}`,
          `edition:${row.edition}:${row.format.toLowerCase()}`,
          1
        );
    }
    const result = new Map<string, string[]>();
    for (const [assetId, entities] of declared)
      result.set(
        assetId,
        [...entities]
          .flatMap(([entity, { keys }]) => [...keys].map((key) => `${entity}|${key}`))
          .sort()
      );
    return result;
  }

  async #assetRows(assetId?: string): Promise<AssetEvidenceRow[]> {
    let query = this.db
      .selectFrom("file_assets as asset")
      .innerJoin("ownership_claims as claim", (join) =>
        join
          .onRef("claim.owner_ref", "=", "asset.id")
          .on("claim.owner_kind", "=", "library")
          .on("claim.active", "=", 1)
      )
      .innerJoin("physical_files as physical", "physical.id", "claim.physical_file_id")
      .select([
        "asset.id as assetId",
        "asset.path as assetPath",
        "asset.media_info as mediaInfo",
        "claim.path as claimPath",
        "physical.id as physicalFileId",
        "physical.device_id as physicalDeviceId",
        "physical.inode as physicalInode",
        "physical.size_bytes as physicalSizeBytes",
        "physical.link_count as physicalLinkCount",
      ])
      .where("asset.missing_since", "is", null)
      .orderBy("asset.id")
      .orderBy("claim.id");
    if (this.excludeAdult)
      query = query.where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("adult_scenes")
              .select("identity_id")
              .whereRef("adult_scenes.file_asset_id", "=", "asset.id")
          )
        )
      );
    if (this.excludeAdult) query = query.where((eb) => eb.not(privateDuplicateRootPath("asset.path", this.registeredRoots())));
    if (assetId) return query.where("asset.id", "=", assetId).limit(2).execute();
    return query.limit(MAX_INPUT_ASSETS + 1).execute();
  }

  async #ownersByPhysical(physicalFileIds: string[]): Promise<Map<string, OwnerRef[]>> {
    const ownersByPhysical = new Map<string, OwnerRef[]>();
    for (const ids of chunks(physicalFileIds, 500)) {
      const rows = await this.db
        .selectFrom("ownership_claims")
        .select([
          "physical_file_id as physicalFileId",
          "owner_kind as ownerKind",
          "owner_ref as ownerRef",
        ])
        .where("active", "=", 1)
        .where("physical_file_id", "in", ids)
        .orderBy("owner_kind")
        .orderBy("owner_ref")
        .execute();
      for (const row of rows) {
        const owners = ownersByPhysical.get(row.physicalFileId) ?? [];
        owners.push({ ownerKind: row.ownerKind, ownerRef: row.ownerRef });
        ownersByPhysical.set(row.physicalFileId, owners);
      }
    }
    return ownersByPhysical;
  }

  #libraryRoots(): RegisteredRoot[] {
    return this.registeredRoots().filter(
      (root) => root.kind === "library" && (!this.excludeAdult || root.domain !== "adult")
    );
  }

  #safeLocation(candidatePath: string, roots = this.#libraryRoots()): SafeLocation | null {
    if (!candidatePath || candidatePath.includes("\0")) return null;
    try {
      const absolute = path.resolve(candidatePath);
      if (
        this.excludeAdult &&
        this.registeredRoots().some(
          (root) => root.domain === "adult" && isWithin(path.resolve(root.path), absolute)
        )
      )
        return null;
      for (const root of roots) {
        const rootPath = path.resolve(root.path);
        if (!isWithin(rootPath, absolute)) continue;
        const relative = path.relative(rootPath, absolute);
        if (
          !relative ||
          path.isAbsolute(relative) ||
          relative.startsWith(`..${path.sep}`) ||
          relative === ".."
        ) {
          continue;
        }
        return {
          rootId: root.id,
          domain: root.domain ?? null,
          relativePath: relative.split(path.sep).join("/"),
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  #clusterView(cluster: DuplicateCluster): IntegrityDuplicateClusterView {
    const roots = this.#libraryRoots();
    return {
      id: cluster.id,
      candidateCount: cluster.candidates.length,
      distinctPhysicalFiles: cluster.evidence.distinctPhysicalFiles,
      audioCodec: cluster.evidence.audioCodec,
      minDurationSeconds: cluster.evidence.minDurationSeconds,
      maxDurationSeconds: cluster.evidence.maxDurationSeconds,
      durationSpreadSeconds: cluster.evidence.durationSpreadSeconds,
      ownerKinds: cluster.evidence.ownerKinds,
      truncated: cluster.truncated,
      candidates: cluster.candidates.flatMap((candidate) => {
        const location = this.#safeLocation(candidate.path, roots);
        if (!location) return [];
        return [
          {
            assetId: candidate.assetId,
            ...location,
            sizeBytes: candidate.source.sizeBytes,
            ownerKinds: ownerKinds(candidate.owners),
          },
        ];
      }),
    };
  }

  async #requirePlan(id: string): Promise<StoredPlanRow> {
    const row = await this.db
      .selectFrom("integrity_duplicate_plans")
      .select([
        "id",
        "status",
        "plan_hash",
        "plan",
        "created_at",
        "updated_at",
        "reviewed_at",
        "last_revalidated_at",
        "revalidation",
      ])
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row)
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.duplicate_review_plan_was_not_1ac10bd949"),
        404
      );
    await this.authorizeEvidence(this.#readPlan(row));
    await this.authorizeEvidence(this.#view(row));
    return row;
  }

  #readPlan(row: StoredPlanRow): DuplicateRepairPlan {
    if (planHash(row.plan) !== row.plan_hash) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.duplicate_review_plan_integrity_could_ac3e085bf5"),
        409
      );
    }
    try {
      const parsed = JSON.parse(row.plan) as unknown;
      if (isDuplicateRepairPlan(parsed)) return parsed;
    } catch {
      // The API error below deliberately withholds raw stored evidence.
    }
    throw new AppError(
      ErrorCode.CONFLICT,
      applicationMessage("apiMessage.duplicate_review_plan_evidence_is_e66919db2f"),
      409
    );
  }

  async #revalidate(plan: DuplicateRepairPlan): Promise<DuplicateRepairRevalidation> {
    return revalidateDuplicateRepairPlan(plan, async (assetId) => this.#currentCandidate(assetId));
  }

  async #persistRevalidation(
    row: StoredPlanRow,
    status: PlanStatus,
    result: DuplicateRepairRevalidation
  ): Promise<boolean> {
    await this.authorizeEvidence(this.#readPlan(row));
    return this.auditWrite(row.id, this.#readPlan(row), async (exec) => {
      const update = exec.updateTable("integrity_duplicate_plans").set({
        status,
        last_revalidated_at: result.checkedAt,
        revalidation: JSON.stringify(sanitizeRevalidation(result)),
        updated_at: nowIso(),
      });
      const persisted =
        status === "stale"
          ? // Once any current revalidation observes drift, stale is terminal: it deliberately wins
            // over an approval or a clean result that started earlier.
            await update.where("id", "=", row.id).where("status", "!=", "stale").executeTakeFirst()
          : // Clean revalidation may advance only the state it actually revalidated. This prevents a
            // delayed clean result from reviving stale or downgrading a concurrent approval.
            await update
              .where("id", "=", row.id)
              .where("status", "=", row.status)
              .executeTakeFirst();
      return Number(persisted.numUpdatedRows ?? 0) === 1;
    });
  }

  private async auditWrite<T>(id: string, plan: unknown, work: (db: Db) => Promise<T>): Promise<T> {
    const run = async (exec: Db) => {
      await recordDuplicatePrivacy(exec, this.registeredRoots(), { id, correlationId: id, plan });
      return work(exec);
    };
    return this.db.isTransaction ? run(this.db) : this.db.transaction().execute(run);
  }

  #view(row: StoredPlanRow): IntegrityDuplicatePlanView {
    const plan = this.#readPlan(row);
    const roots = this.#libraryRoots();
    return {
      id: row.id,
      status: row.status,
      createdAt: row.created_at,
      reviewedAt: row.reviewed_at,
      lastRevalidatedAt: row.last_revalidated_at,
      clusterId: plan.clusterId,
      canonicalAssetId: plan.canonicalAssetId,
      actions: plan.actions.map((action) => {
        const location = this.#safeLocation(action.path, roots);
        return {
          assetId: action.assetId,
          rootId: location?.rootId ?? null,
          domain: location?.domain ?? null,
          relativePath: location?.relativePath ?? null,
          locationAvailable: location !== null,
          kind: action.kind,
          reason: action.reason,
          sizeBytes: action.expected.source.sizeBytes,
          ownerKinds: ownerKinds(action.expected.owners),
        };
      }),
      revalidation: parseSanitizedRevalidation(row.revalidation),
      explanation: [
        "This is a review-only evidence record. It has no filesystem, hardlink, recycle, or torrent effect.",
        "A ready result is only eligible for a future separately reviewed journal handoff; it never authorizes deletion.",
      ],
    };
  }
}

function parseEvidence(mediaInfo: string | null): ParsedEvidence | null {
  if (!mediaInfo) return null;
  try {
    const parsed = JSON.parse(mediaInfo) as unknown;
    if (!isRecord(parsed) || !isDurableMediaIntegrityEvidence(parsed.integrity)) return null;
    const durationSeconds = finiteNonNegativeNumber(parsed.durationSeconds)
      ? parsed.durationSeconds
      : null;
    const firstAudio = Array.isArray(parsed.audio) ? parsed.audio[0] : null;
    const audioCodec =
      isRecord(firstAudio) && typeof firstAudio.codec === "string" ? firstAudio.codec : null;
    const fingerprint = isRecord(parsed.integrity.evidence.audioFingerprint)
      ? parsed.integrity.evidence.audioFingerprint
      : null;
    const fingerprintStatus =
      fingerprint?.status === "available" ||
      fingerprint?.status === "not_applicable" ||
      fingerprint?.status === "unavailable"
        ? fingerprint.status
        : "unavailable";
    const mtimeMs = Date.parse(parsed.integrity.source.mtime);
    if (!Number.isFinite(mtimeMs)) return null;
    return {
      durable: parsed.integrity,
      candidate: {
        integrityStatus: parsed.integrity.evidence.status,
        fingerprint: {
          status: fingerprintStatus,
          algorithm: "pcm-s16le-mono-16000-sha256",
          value: typeof fingerprint?.value === "string" ? fingerprint.value : null,
        },
        durationSeconds,
        audioCodec,
        source: {
          deviceId: parsed.integrity.source.deviceId,
          inode: parsed.integrity.source.inode,
          sizeBytes: parsed.integrity.source.sizeBytes,
          mtimeMs,
          quickHash: parsed.integrity.source.quickHash,
        },
      },
    };
  } catch {
    return null;
  }
}

function isDuplicateRepairPlan(value: unknown): value is DuplicateRepairPlan {
  if (!isRecord(value) || value.version !== 1 || value.mode !== "dry-run") return false;
  if (
    typeof value.id !== "string" ||
    typeof value.clusterId !== "string" ||
    typeof value.canonicalAssetId !== "string"
  ) {
    return false;
  }
  if (
    typeof value.createdAt !== "string" ||
    !Array.isArray(value.actions) ||
    value.actions.length < 2
  )
    return false;
  if (value.review !== null && (!isRecord(value.review) || value.review.status !== "approved"))
    return false;
  return value.actions.every((action) => {
    if (!isRecord(action) || !isDuplicateCandidate(action.expected)) return false;
    return (
      typeof action.assetId === "string" &&
      typeof action.path === "string" &&
      typeof action.physicalFileId === "string" &&
      (action.kind === "retain" ||
        action.kind === "review-for-recycle" ||
        action.kind === "preserve-hardlink-alias" ||
        action.kind === "preserve-variant") &&
      typeof action.reason === "string"
    );
  });
}

function isDuplicateCandidate(value: unknown): value is DuplicateCandidate {
  if (
    !isRecord(value) ||
    !isRecord(value.fingerprint) ||
    !isRecord(value.source) ||
    !Array.isArray(value.owners)
  ) {
    return false;
  }
  return (
    typeof value.assetId === "string" &&
    typeof value.path === "string" &&
    (value.integrityStatus === "healthy" ||
      value.integrityStatus === "corrupt" ||
      value.integrityStatus === "unavailable") &&
    (value.fingerprint.status === "available" ||
      value.fingerprint.status === "not_applicable" ||
      value.fingerprint.status === "unavailable") &&
    value.fingerprint.algorithm === "pcm-s16le-mono-16000-sha256" &&
    (typeof value.fingerprint.value === "string" || value.fingerprint.value === null) &&
    (typeof value.durationSeconds === "number" || value.durationSeconds === null) &&
    (typeof value.audioCodec === "string" || value.audioCodec === null) &&
    typeof value.physicalFileId === "string" &&
    (value.variants === undefined ||
      (Array.isArray(value.variants) &&
        value.variants.every((variant) => typeof variant === "string"))) &&
    value.owners.every(
      (owner) =>
        isRecord(owner) && typeof owner.ownerKind === "string" && typeof owner.ownerRef === "string"
    ) &&
    typeof value.source.deviceId === "string" &&
    typeof value.source.inode === "string" &&
    typeof value.source.sizeBytes === "number" &&
    typeof value.source.mtimeMs === "number" &&
    typeof value.source.quickHash === "string"
  );
}

function sanitizeRevalidation(result: DuplicateRepairRevalidation) {
  return {
    status: result.status,
    readyForJournal: result.readyForJournal,
    checkedAt: result.checkedAt,
    mismatches: result.mismatches.map((mismatch) => ({
      assetId: mismatch.assetId,
      fields: mismatch.fields.filter((field) => /^[a-z_]+$/.test(field)).slice(0, 16),
    })),
  };
}

function parseSanitizedRevalidation(
  value: string | null
): IntegrityDuplicatePlanView["revalidation"] {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!isRecord(parsed) || !Array.isArray(parsed.mismatches)) return null;
    if (
      (parsed.status !== "review-required" &&
        parsed.status !== "stale" &&
        parsed.status !== "ready-for-journal") ||
      typeof parsed.readyForJournal !== "boolean" ||
      typeof parsed.checkedAt !== "string"
    )
      return null;
    const mismatches = parsed.mismatches.flatMap((mismatch) =>
      isRecord(mismatch) &&
      typeof mismatch.assetId === "string" &&
      Array.isArray(mismatch.fields) &&
      mismatch.fields.every((field) => typeof field === "string" && /^[a-z_]+$/.test(field))
        ? [{ assetId: mismatch.assetId, fields: mismatch.fields }]
        : []
    );
    return {
      status: parsed.status,
      readyForJournal: parsed.readyForJournal,
      checkedAt: parsed.checkedAt,
      mismatches,
    };
  } catch {
    return null;
  }
}

function planHash(serializedPlan: string): string {
  return createHash("sha256").update(serializedPlan).digest("hex");
}

function ownerKinds(owners: OwnerRef[]): string[] {
  return [...new Set(owners.map((owner) => owner.ownerKind))].sort();
}

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size)
    result.push(items.slice(index, index + size));
  return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function finiteNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
