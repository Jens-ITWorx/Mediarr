import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import type {
  TorrentRetirementReceipt,
  TorrentRetirementReview,
} from "@mediarr/contracts/torrent-retirement";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { parseComicRelease } from "@mediarr/comics";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  nowIso,
  sql,
  type Db,
  type TorrentRetirementsTable,
  type DownloadClientsTable,
  type Selectable,
} from "@mediarr/database";
import {
  SeedContractStore,
  isContractSatisfied,
  toClientConfig,
  type AdapterRegistry,
  type ClientJob,
} from "@mediarr/download-clients";
import type { SecretBox } from "@mediarr/config";
import type { EffectBroker } from "@mediarr/effects";
import {
  registerPrivacyCorrelation,
  type JobContext,
  type JobEngine,
  type PrivateCorrelationIndex,
} from "@mediarr/jobs";
import type { OwnershipGraph } from "@mediarr/storage";
import {
  adultEnabled,
  adultNotFound,
  isAdultRef,
  isAdultClientCategory,
  isPrivateCorrelation,
} from "./adultScope.js";
import { UNREGISTERED } from "./clientOwnershipSync.js";
import { parseRetirementSourceEvidence } from "./retiredTorrentSource.js";

type TorrentRetirementRow = Selectable<TorrentRetirementsTable>;

// A single-issue search can acquire a range. Use the persisted release, never
// the mutable client display name, for all three retirement checks.
function isPackGrab(grab: { resource_ref: string | null; release_title: string }): boolean {
  const ref = grab.resource_ref ?? "";
  return /^(?:season|seasons|comic-volume):/.test(ref) ||
    (ref.startsWith("comic-issue:") && parseComicRelease(grab.release_title).isPack);
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** Bind effective target configuration, never health/observation timestamps or routing priority. */
export function torrentRetirementClientDigest(client: DownloadClientsTable, secretBox?: SecretBox) {
  return digest({ ...toClientConfig(client, secretBox), enabled: client.enabled === 1 });
}

const MAX_JOBS = 10_000,
  MAX_FILES = 10_000,
  MAX_TRACKERS = 100;
const presenceReview = (row: TorrentRetirementRow) =>
  row.status === "needs_review" && row.reason === "target_present_after_dispatch";
const reconcilable = (row: TorrentRetirementRow) =>
  ["dispatching", "uncertain"].includes(row.status) || presenceReview(row);
function conflict(reason: string): never {
  // Authored reason codes only: adapter errors, tracker URLs/passkeys and paths never leave here.
  throw new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.torrentRetirement.reviewRequired"),
    409,
    {
      reason,
    }
  );
}

export class TorrentRetirementService {
  constructor(
    private readonly deps: {
      db: Db;
      engine: JobEngine;
      registry: AdapterRegistry;
      secretBox?: SecretBox;
      privateCorrelations?: Pick<PrivateCorrelationIndex, "remember">;
      brokerFor: (db: Db) => EffectBroker;
      ownership: Pick<OwnershipGraph, "deactivateOwner">;
    }
  ) {}

  private async access(db: Db, torrentId: string, actorId: string) {
    const actor = await db
      .selectFrom("users")
      .select(["id", "role", "disabled_at"])
      .where("id", "=", actorId)
      .executeTakeFirst();
    if (!actor || actor.role !== "admin" || actor.disabled_at)
      throw new AppError(
        ErrorCode.FORBIDDEN,
        applicationMessage("apiMessage.admin_access_required_812fc83710"),
        403
      );
    const torrent = await db
      .selectFrom("owned_torrents")
      .selectAll()
      .where("id", "=", torrentId)
      .executeTakeFirst();
    if (!torrent) throw adultNotFound();
    const grabs = await db
      .selectFrom("grabs")
      .selectAll()
      .where("download_client_id", "=", torrent.client_id)
      .where(sql<string>`lower(external_client_job_id)`, "=", torrent.hash.toLowerCase())
      .execute();
    const retained = await db
      .selectFrom("torrent_retirements")
      .select(["private_scope", "evidence_json", "job_id"])
      .where("torrent_id", "=", torrentId)
      .where("is_current", "=", 1)
      .executeTakeFirst();
    const retainedJob = retained?.job_id
      ? await db
          .selectFrom("jobs")
          .select(["resource_ref", "correlation_id"])
          .where("id", "=", retained.job_id)
          .executeTakeFirst()
      : null;
    const privateGrab = (
      await Promise.all(grabs.map((grab) => isPrivateCorrelation(db, grab.correlation_id)))
    ).some(Boolean);
    const adult =
      isAdultRef(torrent.mediarr_ref) ||
      isAdultClientCategory(torrent.category) ||
      grabs.some((g) => isAdultRef(g.resource_ref)) ||
      privateGrab ||
      retained?.private_scope === "adult" ||
      parseRetirementSourceEvidence(retained?.evidence_json)?.privateScope === "adult" ||
      isAdultRef(retainedJob?.resource_ref) ||
      (await isPrivateCorrelation(db, retainedJob?.correlation_id));
    if (adult) {
      const permission = await db
        .selectFrom("user_permissions")
        .select("permission")
        .where("user_id", "=", actorId)
        .where("permission", "=", "adult")
        .executeTakeFirst();
      if (!permission || !(await adultEnabled(db))) throw adultNotFound();
    }
    return { torrent, grabs, adult };
  }

  private async binding(db: Db, torrentId: string, actorId: string) {
    const { torrent, grabs, adult } = await this.access(db, torrentId, actorId);
    const client = await db
      .selectFrom("download_clients")
      .selectAll()
      .where("id", "=", torrent.client_id)
      .executeTakeFirst();
    if (!client || client.enabled !== 1) conflict("client_unavailable");
    const grab = grabs.length === 1 ? grabs[0]! : null;
    const contract = grab ? await new SeedContractStore(db).getByGrab(grab.id) : undefined;
    const claims = await db
      .selectFrom("ownership_claims")
      .selectAll()
      .where("owner_kind", "=", "torrent")
      .where("owner_ref", "=", torrent.id)
      .where("active", "=", 1)
      .orderBy("id")
      .limit(MAX_FILES + 1)
      .execute();
    const content = await db
      .selectFrom("torrent_content")
      .selectAll()
      .where("torrent_id", "=", torrent.id)
      .orderBy("id")
      .limit(MAX_FILES + 1)
      .execute();
    const physical = await db
      .selectFrom("ownership_claims as c")
      .innerJoin("physical_files as p", "p.id", "c.physical_file_id")
      .select([
        "c.id as claimId",
        "c.physical_file_id as physicalFileId",
        "c.path",
        "c.created_at as claimedAt",
        "p.device_id as deviceId",
        "p.inode",
        "p.size_bytes as sizeBytes",
      ])
      .where("c.owner_kind", "=", "torrent")
      .where("c.owner_ref", "=", torrent.id)
      .where("c.active", "=", 1)
      .orderBy("c.id")
      .limit(MAX_FILES + 1)
      .execute();
    const plan = grab?.import_plan_id
      ? await db
          .selectFrom("import_plans")
          .select(["id", "status"])
          .where("id", "=", grab.import_plan_id)
          .executeTakeFirst()
      : undefined;
    // Fresh graph observations refresh telemetry and last_seen; those timestamps do not change
    // the reviewed identity. Seed satisfaction can only strengthen the same immutable obligations.
    const dbHash = digest({
      privacyScope: adult ? "adult" : null,
      clientConfig: torrentRetirementClientDigest(client, this.deps.secretBox),
      torrent: {
        id: torrent.id,
        clientId: torrent.client_id,
        hash: torrent.hash,
        state: torrent.state,
        name: torrent.name,
        savePath: torrent.save_path,
        category: torrent.category,
        tags: torrent.tags,
        ref: torrent.mediarr_ref,
      },
      grabs,
      claims,
      content,
      physical,
      plan,
      contract: contract ? { ...contract, satisfied_at: null } : null,
    });
    return {
      torrent,
      client,
      adult,
      grab,
      contract,
      claims,
      content,
      physical,
      plan,
      dbHash,
      configHash: torrentRetirementClientDigest(client, this.deps.secretBox),
    };
  }

  private adapter(kind: string) {
    let adapter: ReturnType<AdapterRegistry["get"]>;
    try {
      adapter = this.deps.registry.get(kind);
    } catch {
      conflict("unsupported_client");
    }
    if (
      adapter.capabilities.protocol !== "torrent" ||
      !adapter.capabilities.supportsRemove ||
      !adapter.remove ||
      !adapter.capabilities.reportsFiles ||
      !adapter.getFiles ||
      !adapter.capabilities.reportsTrackers ||
      !adapter.getTrackers
    )
      conflict("unsupported_client");
    return adapter;
  }

  private async jobs(
    adapter: ReturnType<TorrentRetirementService["adapter"]>,
    config: ReturnType<typeof toClientConfig>
  ) {
    let jobs: ClientJob[];
    try {
      if (!adapter.getJobsSnapshot) conflict("snapshot_incomplete");
      const snapshot = await adapter.getJobsSnapshot(config);
      const observedAt = Date.parse(snapshot.observedAt);
      if (
        snapshot.complete !== true ||
        snapshot.authenticated !== true ||
        !Number.isFinite(observedAt) ||
        observedAt > Date.now() ||
        Date.now() - observedAt > 60_000
      )
        conflict("snapshot_incomplete");
      jobs = snapshot.jobs;
    } catch (error) {
      if (error instanceof AppError) throw error;
      conflict("snapshot_unavailable");
    }
    if (
      !Array.isArray(jobs) ||
      jobs.length > MAX_JOBS ||
      jobs.some((j) => !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(j.externalId)) ||
      new Set(jobs.map((j) => j.externalId.toLowerCase())).size !== jobs.length
    )
      conflict("snapshot_incomplete");
    return jobs;
  }

  private async evidence(torrentId: string, actorId: string, observedJobs?: ClientJob[]) {
    const binding = await this.binding(this.deps.db, torrentId, actorId);
    const { torrent, client, grab, contract, claims, content, physical, plan } = binding;
    if (torrent.state !== "unregistered" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(torrent.hash))
      conflict("finding_changed");
    if (
      !grab ||
      grab.status !== "imported" ||
      !grab.resource_ref ||
      plan?.status !== "completed" ||
      claims.length === 0
    )
      conflict("imported_ownership_required");
    if (
      claims.length > MAX_FILES ||
      !content.length ||
      content.length > MAX_FILES ||
      physical.length !== claims.length ||
      content.some(
        (file) =>
          file.missing !== 0 ||
          !file.physical_file_id ||
          !physical.some(
            (p) => p.physicalFileId === file.physical_file_id && p.path === file.abs_path
          )
      )
    )
      conflict("source_binding_unavailable");
    for (const file of physical) {
      const actual = await lstat(file.path, { bigint: true }).catch(() => null);
      if (
        !actual ||
        !actual.isFile() ||
        actual.isSymbolicLink() ||
        String(actual.dev) !== file.deviceId ||
        String(actual.ino) !== file.inode ||
        Number(actual.size) !== file.sizeBytes
      )
        conflict("source_identity_changed");
    }
    const adapter = this.adapter(client.kind),
      config = toClientConfig(client, this.deps.secretBox);
    const jobs = observedJobs ?? (await this.jobs(adapter, config));
    const job = jobs.find((j) => j.externalId.toLowerCase() === torrent.hash.toLowerCase());
    if (!job) conflict("target_absent");
    let files, trackers;
    try {
      files = await adapter.getFiles!(config, job.externalId);
      trackers = await adapter.getTrackers!(config, job.externalId);
    } catch {
      conflict("target_evidence_unavailable");
    }
    if (
      !files.length ||
      files.length > MAX_FILES ||
      !trackers.length ||
      trackers.length > MAX_TRACKERS
    )
      conflict("target_evidence_incomplete");
    if (
      files.length !== content.length ||
      files.some(
        (file) =>
          !content.some(
            (member) =>
              member.rel_path.replaceAll("\\", "/") === file.path.replaceAll("\\", "/") &&
              member.size_bytes === file.sizeBytes
          )
      )
    )
      conflict("source_membership_changed");
    // A healthy/unknown tracker on the same torrent is not authority to retire it. Cached findings
    // alone and free-form job error messages are insufficient.
    if (!trackers.every((t) => typeof t.status === "string" && UNREGISTERED.test(t.status)))
      conflict("tracker_not_unregistered");
    const held =
      !contract ||
      ["migration-adoption", "migration-adoption-released"].includes(contract.source) ||
      (!contract.satisfied_at &&
        !isContractSatisfied(contract, job, {
          isPack: isPackGrab(grab),
        }));
    const identity = {
      externalId: job.externalId,
      name: job.name,
      state: job.state,
      progress: job.progress,
      sizeBytes: job.sizeBytes,
      savePath: job.savePath,
      contentPath: job.contentPath,
      category: job.category,
      tags: job.tags ?? [],
    };
    const evidenceHash = digest({ dbHash: binding.dbHash, identity, files, trackers });
    return {
      ...binding,
      adapter,
      config,
      job,
      evidenceHash,
      held,
      ids: jobs.map((j) => j.externalId.toLowerCase()).sort(),
    };
  }

  private publicReceipt(row: TorrentRetirementRow): TorrentRetirementReceipt {
    return {
      id: row.id,
      torrentId: row.torrent_id,
      status: row.status === "dispatching" ? ("uncertain" as const) : row.status,
      jobId: row.job_id,
      reason: row.reason,
      deleteData: false as const,
      canReconcile: reconcilable(row),
    };
  }

  private async predecessor(db: Db, row: TorrentRetirementRow, lock = false) {
    const confirmedPresence =
      presenceReview(row) && parseRetirementSourceEvidence(row.evidence_json) !== null;
    if (
      row.is_current !== 1 ||
      (row.evidence_json !== null && !confirmedPresence) ||
      !row.job_id ||
      !["queued", "needs_review"].includes(row.status)
    )
      return null;
    if (lock)
      await db
        .updateTable("jobs")
        .set({ execution_generation: sql.ref("execution_generation") })
        .where("id", "=", row.job_id)
        .execute();
    const job = await db
      .selectFrom("jobs")
      .select(["id", "type", "payload", "status", "execution_generation", "finished_at", "result"])
      .where("id", "=", row.job_id)
      .executeTakeFirst();
    if (
      !job ||
      job.type !== (confirmedPresence ? "torrent.retire-reconcile" : "torrent.retire") ||
      !job.finished_at ||
      !["failed", "cancelled", "succeeded"].includes(job.status)
    )
      return null;
    try {
      if (JSON.parse(job.payload)?.retirementId !== row.id) return null;
      if (confirmedPresence) {
        if (job.status !== "succeeded" || !job.result || job.result.length > 4096) return null;
        const outcome = JSON.parse(job.result);
        if (
          outcome.id !== row.id ||
          outcome.status !== "needs_review" ||
          outcome.reason !== "target_present_after_dispatch" ||
          outcome.presenceEvidence?.version !== 1 ||
          outcome.presenceEvidence.snapshots !== 2 ||
          outcome.presenceEvidence.evidenceHash !== row.evidence_hash ||
          outcome.presenceEvidence.configHash !== row.config_hash
        )
          return null;
      }
    } catch {
      return null;
    }
    return {
      intentId: row.id,
      jobId: job.id,
      status: job.status,
      generation: job.execution_generation,
      finishedAt: job.finished_at,
      presenceEvidenceDigest: confirmedPresence ? digest(job.result) : null,
    };
  }

  private reviewRevision(
    evidenceHash: string,
    predecessor: Awaited<ReturnType<TorrentRetirementService["predecessor"]>>
  ) {
    return digest({ scope: "torrent-retirement-review-v2", evidenceHash, predecessor });
  }

  async review(torrentId: string, actorId: string): Promise<TorrentRetirementReview> {
    await this.access(this.deps.db, torrentId, actorId);
    const existing = await this.deps.db
      .selectFrom("torrent_retirements")
      .selectAll()
      .where("torrent_id", "=", torrentId)
      .where("is_current", "=", 1)
      .executeTakeFirst();
    if (existing) {
      const job = existing.job_id
        ? await this.deps.db
            .selectFrom("jobs")
            .select("status")
            .where("id", "=", existing.job_id)
            .executeTakeFirst()
        : null;
      const stopped = !job || !["queued", "running"].includes(job.status);
      const receipt = this.publicReceipt(existing);
      receipt.canReconcile = receipt.canReconcile && stopped;
      if (existing.status === "queued" && stopped) {
        receipt.status = "needs_review";
        receipt.reason = "job_stopped_before_dispatch";
      }
      const previous = await this.predecessor(this.deps.db, existing);
      if (previous) {
        // Only an explicit new review can authorize a new attempt. Preserve the old receipt even
        // offline; an unavailable provider/config/source must never hide durable uncertainty.
        try {
          const fresh = await this.evidence(torrentId, actorId);
          if (!fresh.held)
            return {
              torrentId,
              canApply: true,
              revision: this.reviewRevision(fresh.evidenceHash, previous),
              reason: null,
              deleteData: false,
              receipt: null,
            };
        } catch {
          /* expose the retained receipt below, with no new authority */
        }
      }
      return {
        torrentId,
        canApply: false,
        revision: null,
        reason: receipt.reason ?? "intent_exists",
        deleteData: false,
        receipt,
      };
    }
    const current = await this.evidence(torrentId, actorId);
    return {
      torrentId,
      canApply: !current.held,
      revision: this.reviewRevision(current.evidenceHash, null),
      reason: current.held ? "seed_obligations_held" : null,
      deleteData: false,
      receipt: null,
    };
  }

  private async lock(db: Db, torrentId: string, clientId: string) {
    for (const key of ["migration.takeover.state", "runtime.denyAllSideEffects"])
      await db
        .updateTable("app_settings")
        .set({ value: sql.ref("value") })
        .where("key", "=", key)
        .execute();
    await db
      .updateTable("download_clients")
      .set({ enabled: sql.ref("enabled") })
      .where("id", "=", clientId)
      .execute();
    await db
      .updateTable("owned_torrents")
      .set({ state: sql.ref("state") })
      .where("id", "=", torrentId)
      .execute();
    const target = await db
      .selectFrom("owned_torrents")
      .select("hash")
      .where("id", "=", torrentId)
      .executeTakeFirstOrThrow();
    const grabs = db
      .selectFrom("grabs")
      .select("id")
      .where("download_client_id", "=", clientId)
      .where(sql<string>`lower(external_client_job_id)`, "=", target.hash.toLowerCase());
    await db
      .updateTable("grabs")
      .set({ status: sql.ref("status") })
      .where("id", "in", grabs)
      .execute();
    await db
      .updateTable("seed_contracts")
      .set({ satisfied_at: sql.ref("satisfied_at") })
      .where("grab_id", "in", grabs)
      .execute();
    await db
      .updateTable("ownership_claims")
      .set({ active: sql.ref("active") })
      .where("owner_kind", "=", "torrent")
      .where("owner_ref", "=", torrentId)
      .execute();
  }

  private async authorize(db: Db) {
    const grant = await this.deps.brokerFor(db).authorize("EXTERNAL_MUTATION", "download.remove");
    if (!grant.granted)
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        applicationMessage("apiMessage.torrentRetirement.policyDenied"),
        503
      );
    return grant.capability;
  }

  async apply(torrentId: string, expectedRevision: string, actorId: string, correlationId: string) {
    await this.authorize(this.deps.db);
    await this.access(this.deps.db, torrentId, actorId);
    const prior = await this.deps.db
      .selectFrom("torrent_retirements")
      .selectAll()
      .where("torrent_id", "=", torrentId)
      .where("is_current", "=", 1)
      .executeTakeFirst();
    const previous = prior ? await this.predecessor(this.deps.db, prior) : null;
    if (prior && !previous) {
      if (prior.review_revision !== expectedRevision) conflict("evidence_changed");
      return this.publicReceipt(prior);
    }
    const fresh = await this.evidence(torrentId, actorId);
    if (this.reviewRevision(fresh.evidenceHash, previous) !== expectedRevision)
      conflict("evidence_changed");
    if (fresh.held) conflict("seed_obligations_held");
    let privateRegistration = false;
    const result = await this.deps.db.transaction().execute(async (trx) => {
      await this.lock(trx, torrentId, fresh.client.id);
      await this.authorize(trx);
      const current = await this.binding(trx, torrentId, actorId);
      if (current.dbHash !== fresh.dbHash) conflict("evidence_changed");
      await trx
        .updateTable("torrent_retirements")
        .set({ is_current: sql.ref("is_current") })
        .where("torrent_id", "=", torrentId)
        .where("is_current", "=", 1)
        .execute();
      const existing = await trx
        .selectFrom("torrent_retirements")
        .selectAll()
        .where("torrent_id", "=", torrentId)
        .where("is_current", "=", 1)
        .executeTakeFirst();
      const predecessor = existing ? await this.predecessor(trx, existing, true) : null;
      if (existing && !predecessor) {
        if (existing.review_revision !== expectedRevision) conflict("evidence_changed");
        return this.publicReceipt(existing);
      }
      if (this.reviewRevision(fresh.evidenceHash, predecessor) !== expectedRevision)
        conflict("evidence_changed");
      if (
        !(
          await new SeedContractStore(trx).isCleanupEligible(current.grab!, fresh.job, {
            isPack: isPackGrab(current.grab!),
          })
        ).eligible
      )
        conflict("seed_obligations_held");
      if (existing) {
        let supersede = trx
          .updateTable("torrent_retirements")
          .set({ is_current: 0 })
          .where("id", "=", existing.id)
          .where("is_current", "=", 1)
          .where("status", "in", ["queued", "needs_review"]);
        supersede =
          predecessor?.presenceEvidenceDigest && existing.evidence_json
            ? supersede
                .where("evidence_json", "=", existing.evidence_json)
                .where("reason", "=", "target_present_after_dispatch")
            : supersede.where("evidence_json", "is", null);
        const changed = await supersede.executeTakeFirst();
        if (Number(changed.numUpdatedRows) !== 1) conflict("execution_changed");
      }
      const id = randomUUID(),
        now = nowIso();
      await trx
        .insertInto("torrent_retirements")
        .values({
          id,
          torrent_id: torrentId,
          is_current: 1,
          supersedes_id: existing?.id ?? null,
          review_revision: expectedRevision,
          client_id: current.client.id,
          external_id: current.torrent.hash,
          grab_id: current.grab!.id,
          evidence_hash: fresh.evidenceHash,
          config_hash: current.configHash,
          snapshot_ids: JSON.stringify(fresh.ids),
          evidence_json: null,
          requested_by: actorId,
          private_scope: current.adult ? "adult" : null,
          status: "queued",
          job_id: null,
          reason: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
      if (current.adult) {
        await registerPrivacyCorrelation(trx, correlationId, "adult");
        privateRegistration = true;
      }
      const job = await this.deps.engine.enqueueInTransaction(
        trx,
        "torrent.retire",
        { retirementId: id },
        {
          resourceRef: current.grab!.resource_ref!,
          idempotencyKey: `torrent-retire:${id}`,
          maxAttempts: 1,
          correlationId,
        }
      );
      await trx
        .updateTable("torrent_retirements")
        .set({ job_id: job.id })
        .where("id", "=", id)
        .execute();
      return this.publicReceipt(
        await trx
          .selectFrom("torrent_retirements")
          .selectAll()
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      );
    });
    if (privateRegistration) this.deps.privateCorrelations?.remember(correlationId);
    return result;
  }

  private sourceEvidence(current: Awaited<ReturnType<TorrentRetirementService["binding"]>>) {
    return JSON.stringify({
      version: 1,
      privateScope: current.adult ? "adult" : null,
      torrentId: current.torrent.id,
      clientId: current.client.id,
      externalId: current.torrent.hash,
      grab: {
        id: current.grab!.id,
        status: current.grab!.status,
        resourceRef: current.grab!.resource_ref,
        importPlanId: current.grab!.import_plan_id,
      },
      importPlan: current.plan,
      seedContract: current.contract,
      claims: current.physical,
      content: current.content,
    });
  }

  private sameSourceEvidence(
    current: Awaited<ReturnType<TorrentRetirementService["binding"]>>,
    saved: string | null
  ) {
    const proof = parseRetirementSourceEvidence(saved);
    const live = parseRetirementSourceEvidence(this.sourceEvidence(current));
    return proof !== null && live !== null && digest(proof) === digest(live);
  }

  private async update(
    db: Db,
    id: string,
    status: TorrentRetirementRow["status"],
    reason: string | null
  ) {
    await db
      .updateTable("torrent_retirements")
      .set({ status, reason, updated_at: nowIso() })
      .where("id", "=", id)
      .execute();
  }

  async execute(ctx: JobContext) {
    if (!ctx.withActiveTransaction || !ctx.assertActive)
      throw new Error("Torrent retirement requires a durable execution fence");
    const id = (ctx.payload as { retirementId: string }).retirementId;
    let row = await this.deps.db
      .selectFrom("torrent_retirements")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    if (row.is_current !== 1 || row.status !== "queued") return this.publicReceipt(row); // dispatching/uncertain is NEVER retried
    let fresh;
    try {
      fresh = await this.evidence(row.torrent_id, row.requested_by);
    } catch {
      await ctx.withActiveTransaction((trx) =>
        this.update(trx, id, "needs_review", "evidence_unavailable")
      );
      return { status: "needs_review" };
    }
    if (
      fresh.evidenceHash !== row.evidence_hash ||
      fresh.configHash !== row.config_hash ||
      fresh.held
    ) {
      await ctx.withActiveTransaction((trx) =>
        this.update(trx, id, "needs_review", "evidence_changed")
      );
      return { status: "needs_review" };
    }
    await ctx.withActiveTransaction(async (trx) => {
      await this.lock(trx, row.torrent_id, row.client_id);
      await this.authorize(trx);
      const current = await this.binding(trx, row.torrent_id, row.requested_by);
      if (current.dbHash !== fresh.dbHash) conflict("evidence_changed");
      const receipt = await trx
        .selectFrom("torrent_retirements")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      if (receipt.is_current !== 1 || receipt.status !== "queued" || receipt.job_id !== ctx.jobId)
        conflict("execution_changed");
      if (
        !(
          await new SeedContractStore(trx).isCleanupEligible(current.grab!, fresh.job, {
            isPack: isPackGrab(current.grab!),
          })
        ).eligible
      )
        conflict("seed_obligations_held");
      const fulfilledContract = await new SeedContractStore(trx).getByGrab(current.grab!.id);
      if (!fulfilledContract?.satisfied_at) conflict("seed_obligations_held");
      const sourceEvidence = this.sourceEvidence({ ...current, contract: fulfilledContract });
      if (!parseRetirementSourceEvidence(sourceEvidence)) conflict("source_evidence_invalid");
      await trx
        .updateTable("torrent_retirements")
        .set({
          status: "dispatching",
          reason: null,
          evidence_json: sourceEvidence,
          updated_at: nowIso(),
        })
        .where("id", "=", id)
        .execute(); // committed BEFORE the first possible RPC
    });
    try {
      ctx.signal.throwIfAborted();
      await ctx.assertActive();
      const current = await this.binding(this.deps.db, row.torrent_id, row.requested_by);
      if (current.dbHash !== fresh.dbHash) conflict("evidence_changed");
      const cap = await this.authorize(this.deps.db);
      ctx.signal.throwIfAborted();
      await ctx.assertActive();
      ctx.signal.throwIfAborted();
      await fresh.adapter.remove!(cap, fresh.config, fresh.job.externalId, { deleteData: false });
    } catch {
      await ctx.withActiveTransaction((trx) =>
        this.update(trx, id, "uncertain", "remove_outcome_uncertain")
      );
      return { status: "uncertain", deleteData: false };
    }
    // A response acknowledgement alone cannot release ownership. Re-read real complete listings.
    row = await this.deps.db
      .selectFrom("torrent_retirements")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    return this.reconcileEvidence(row, ctx);
  }

  async enqueueReconcile(torrentId: string, actorId: string, correlationId: string) {
    await this.authorize(this.deps.db);
    const bound = await this.binding(this.deps.db, torrentId, actorId);
    let privateRegistration = false;
    const result = await this.deps.db.transaction().execute(async (trx) => {
      await this.lock(trx, torrentId, bound.client.id);
      await this.authorize(trx);
      const current = await this.binding(trx, torrentId, actorId);
      const row = await trx
        .selectFrom("torrent_retirements")
        .selectAll()
        .where("torrent_id", "=", torrentId)
        .where("is_current", "=", 1)
        .executeTakeFirst();
      if (!row) conflict("intent_required");
      if (row.status === "retired") return this.publicReceipt(row);
      const job = row.job_id
        ? await trx
            .selectFrom("jobs")
            .select("status")
            .where("id", "=", row.job_id)
            .executeTakeFirst()
        : null;
      if (job && ["queued", "running"].includes(job.status)) conflict("job_active");
      if (!reconcilable(row)) conflict("reconciliation_unavailable");
      // Current admin requests a read-only reconciliation; the original requester must still be
      // authorized too, so a revoked grant can never be revived through a different actor.
      if (current.adult) {
        await registerPrivacyCorrelation(trx, correlationId, "adult");
        privateRegistration = true;
      }
      const next = await this.deps.engine.enqueueInTransaction(
        trx,
        "torrent.retire-reconcile",
        { retirementId: row.id },
        {
          resourceRef: current.grab?.resource_ref ?? `torrent:${torrentId}`,
          maxAttempts: 1,
          idempotencyKey: `torrent-reconcile:${row.id}`,
          correlationId,
        }
      );
      await trx
        .updateTable("torrent_retirements")
        .set({ job_id: next.id, status: "uncertain", updated_at: nowIso() })
        .where("id", "=", row.id)
        .execute();
      return this.publicReceipt({ ...row, job_id: next.id, status: "uncertain" });
    });
    if (privateRegistration) this.deps.privateCorrelations?.remember(correlationId);
    return result;
  }

  async reconcile(ctx: JobContext) {
    const row = await this.deps.db
      .selectFrom("torrent_retirements")
      .selectAll()
      .where("id", "=", (ctx.payload as { retirementId: string }).retirementId)
      .executeTakeFirstOrThrow();
    if (row.status === "retired") return this.publicReceipt(row);
    if (row.is_current !== 1 || !reconcilable(row)) conflict("reconciliation_unavailable");
    return this.reconcileEvidence(row, ctx);
  }

  private async reconcileEvidence(row: TorrentRetirementRow, ctx: JobContext) {
    if (!ctx.withActiveTransaction || !ctx.assertActive)
      throw new Error("Reconciliation requires durable execution fence");
    try {
      const bound = await this.binding(this.deps.db, row.torrent_id, row.requested_by);
      if (
        bound.configHash !== row.config_hash ||
        bound.grab?.id !== row.grab_id ||
        bound.grab.status !== "imported" ||
        !this.sameSourceEvidence(bound, row.evidence_json)
      )
        conflict("binding_changed");
      if (!(await new SeedContractStore(this.deps.db).isCleanupEligible(bound.grab, null)).eligible)
        conflict("seed_obligations_held");
      const adapter = this.adapter(bound.client.kind),
        config = toClientConfig(bound.client, this.deps.secretBox);
      if (row.snapshot_ids.length > 700_000) conflict("snapshot_incomplete");
      const before: unknown = JSON.parse(row.snapshot_ids);
      if (
        !Array.isArray(before) ||
        before.length > MAX_JOBS ||
        before.some(
          (id) => typeof id !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(id)
        ) ||
        new Set(before).size !== before.length
      )
        conflict("snapshot_incomplete");
      const survivors = (before as string[]).filter((id) => id !== row.external_id.toLowerCase());
      let confirmedPresent: boolean | undefined;
      let survivingAnchors: Set<string> | null = null;
      for (let pass = 0; pass < 2; pass++) {
        ctx.signal.throwIfAborted();
        await ctx.assertActive();
        const jobs = await this.jobs(adapter, config),
          ids = new Set(jobs.map((j) => j.externalId.toLowerCase()));
        const present = ids.has(row.external_id.toLowerCase());
        if (confirmedPresent !== undefined && confirmedPresent !== present)
          conflict("target_presence_changed");
        confirmedPresent = present;
        if (present) {
          const proof = await this.evidence(row.torrent_id, row.requested_by, jobs);
          if (proof.held || proof.evidenceHash !== row.evidence_hash)
            conflict("target_evidence_changed");
        } else {
          const presentAnchors = new Set(survivors.filter((id) => ids.has(id)));
          const previousAnchors: ReadonlySet<string> = survivingAnchors ?? presentAnchors;
          survivingAnchors = new Set<string>();
          for (const anchor of previousAnchors)
            if (presentAnchors.has(anchor)) survivingAnchors.add(anchor);
          // Other torrents may have been retired since review. One identical reviewed survivor
          // in BOTH complete authenticated observations anchors the absence; empty or disjoint
          // inventories never authorize releasing the target's ownership.
          if (!survivingAnchors.size) conflict("absence_not_authoritative");
        }
      }
      await ctx.withActiveTransaction(async (trx) => {
        await this.lock(trx, row.torrent_id, row.client_id);
        await this.authorize(trx);
        const current = await this.binding(trx, row.torrent_id, row.requested_by);
        if (
          current.configHash !== row.config_hash ||
          current.grab?.id !== row.grab_id ||
          current.grab.status !== "imported" ||
          !this.sameSourceEvidence(current, row.evidence_json)
        )
          conflict("binding_changed");
        if (!(await new SeedContractStore(trx).isCleanupEligible(current.grab, null)).eligible)
          conflict("seed_obligations_held");
        const receipt = await trx
          .selectFrom("torrent_retirements")
          .selectAll()
          .where("id", "=", row.id)
          .executeTakeFirstOrThrow();
        if (receipt.is_current !== 1 || receipt.job_id !== ctx.jobId || !reconcilable(receipt))
          conflict("execution_changed");
        if (confirmedPresent) {
          await this.update(trx, row.id, "needs_review", "target_present_after_dispatch");
          return;
        }
        await this.deps.ownership.deactivateOwner(
          { ownerKind: "torrent", ownerRef: row.torrent_id },
          trx
        );
        await trx
          .updateTable("owned_torrents")
          .set({ state: "removed" })
          .where("id", "=", row.torrent_id)
          .execute();
        await this.update(trx, row.id, "retired", null);
      });
      if (confirmedPresent)
        return {
          id: row.id,
          status: "needs_review",
          reason: "target_present_after_dispatch",
          deleteData: false,
          presenceEvidence: {
            version: 1,
            snapshots: 2,
            evidenceHash: row.evidence_hash,
            configHash: row.config_hash,
          },
        };
      return { id: row.id, status: "retired", deleteData: false };
    } catch {
      await ctx.withActiveTransaction((trx) =>
        this.update(trx, row.id, "uncertain", "absence_not_authoritative")
      );
      return { id: row.id, status: "uncertain", deleteData: false };
    }
  }
}
