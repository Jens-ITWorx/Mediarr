import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Db } from "@mediarr/database";
import { isPostgresDb, nowIso, sql } from "@mediarr/database";
import { withMusicEditionWrite, withMusicRepresentationWrite } from "@mediarr/domain";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import type { SlskdDownloadExecutor } from "./executor.js";
import type { SoulseekMusicImport, SoulseekImportPolicy, SoulseekImportResult } from "./import.js";
import { PeerHistoryStore } from "./snapshot.js";
import type { PeerCandidate } from "./types.js";
import {
  assertMusicImportBinding,
  captureMusicImportBinding,
  type MusicImportBinding,
} from "./binding.js";
import {
  assertMusicQualityPolicy,
  readMusicQualityPolicy,
  type MusicQualityEvidence,
} from "./quality-policy.js";
import {
  assertMusicRenditionBinding,
  validateSavedMusicRenditionBinding,
  type MusicRenditionBinding,
} from "./rendition-binding.js";
import { rankSoulseekCandidates } from "./matching.js";
import { AUDIO_EXT } from "./client.js";
import {
  MAX_DESIRED_RECEIPT_ADMISSIONS,
  captureDesiredReceiptAdmission,
  verifyDesiredReceiptAdmissions,
  withinDesiredReceiptAdmissionBudget,
  type DesiredReceiptAdmission,
} from "./desired-receipt-admission.js";
import { renditionTransferCandidateSchema as candidateSchema } from "./transfer-candidate.js";
import {
  assertFreshMusicDesiredRenditionBinding,
  validateSavedMusicDesiredRenditionBinding,
  type MusicDesiredRenditionBinding,
} from "./desired-rendition-binding.js";
import {
  parseDesiredRenditionTransferEnvelope,
  serializeDesiredRenditionTransferEnvelope,
  type DesiredRenditionTransferEnvelope,
} from "./desired-rendition-transfer-envelope.js";

export interface SoulseekRenditionTransferAuthority {
  assertActive: (transaction?: Db) => Promise<void>;
  authorizeMutate: (transaction: Db) => Promise<EffectCapability | null>;
}
export interface SoulseekRenditionTransferInput extends SoulseekRenditionTransferAuthority {
  resourceRef: string;
  albumIdentityId: string;
  candidate: PeerCandidate;
  binding: MusicRenditionBinding;
  authorizeDownload: (transaction?: Db) => Promise<EffectCapability | null>;
  snapshotId?: string;
  correlationId?: string;
}
export interface SoulseekRenditionImportInput {
  resourceRef: string;
  albumIdentityId: string;
  completedPath: string;
  policy: SoulseekImportPolicy;
  binding: MusicRenditionBinding;
  transferId: string;
}
/** Receipt reconciliation is read-only; new effects require the importer's own current guards. */
export interface SoulseekRenditionImporter {
  importRenditionTransfer(input: SoulseekRenditionImportInput): Promise<SoulseekImportResult>;
  /** Optional proof-only reader: cannot probe, plan, create intents or perform any effects. */
  reconcileRenditionTransfer?(input: SoulseekRenditionImportInput): Promise<SoulseekImportResult>;
}
export interface SoulseekDesiredRenditionImporter {
  importDesiredRenditionTransfer(input: { transferId: string }): Promise<SoulseekImportResult>;
  reconcileDesiredRenditionTransfer(input: { transferId: string }): Promise<SoulseekImportResult>;
}
export interface SoulseekDesiredRenditionTransferInput extends SoulseekRenditionTransferAuthority {
  resourceRef: string;
  albumIdentityId: string;
  candidate: PeerCandidate;
  binding: MusicRenditionBinding;
  desiredBinding: MusicDesiredRenditionBinding;
  authorizeDownload: (transaction?: Db) => Promise<EffectCapability | null>;
  snapshotId?: string;
  correlationId: string;
  signal?: AbortSignal;
}
export class MusicRenditionTransferError extends Error {
  readonly statusCode = 409;
  constructor() {
    super("Music rendition transfer requires current authority and unchanged saved evidence");
    this.name = "MusicRenditionTransferError";
  }
}

const renditionUuid = z.string().uuid();
const renditionHash = z.string().regex(/^[a-f0-9]{64}$/);
const renditionText = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => !!value.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(value));
const savedRenditionSchema = z.custom<MusicRenditionBinding>((value) => {
  try {
    validateSavedMusicRenditionBinding(value);
    return true;
  } catch {
    return false;
  }
});
const renditionEnvelopeSchema = z
  .object({
    version: z.literal(3),
    candidate: candidateSchema,
    batchId: renditionUuid,
    destination: z.string().max(64),
    binding: savedRenditionSchema,
    policy: z
      .object({
        requireLossless: z.boolean(),
        allowUpgrade: z.literal(false),
        preserveSource: z.literal(true),
      })
      .strict(),
    integrity: renditionHash,
  })
  .strict();
export interface RenditionTransferEnvelope {
  version: 3;
  candidate: PeerCandidate;
  batchId: string;
  destination: string;
  binding: MusicRenditionBinding;
  policy: { requireLossless: boolean; allowUpgrade: false; preserveSource: true };
  integrity: string;
}
const renditionEnvelopeLimit = 64 * 1024 * 1024;
const boundedRenditionCandidate = (db: Db) => {
  const bytes = isPostgresDb(db)
    ? sql<number>`octet_length(candidate)`
    : sql<number>`length(cast(candidate as blob))`;
  return sql<
    string | null
  >`case when ${bytes} <= ${renditionEnvelopeLimit} then candidate else null end`.as("candidate");
};
const evidenceHash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const renditionPolicy = (binding: MusicRenditionBinding): RenditionTransferEnvelope["policy"] => ({
  requireLossless: binding.audioGoal.tier === "lossless",
  allowUpgrade: false,
  preserveSource: true,
});

/** Strict bounded restart decoding; hashes preserve the saved binding's original JSON ordering. */
export function parseRenditionTransferEnvelope(raw: string): RenditionTransferEnvelope {
  try {
    if (Buffer.byteLength(raw) > renditionEnvelopeLimit) throw new MusicRenditionTransferError();
    const value: unknown = JSON.parse(raw);
    const parsed = renditionEnvelopeSchema.safeParse(value);
    if (!parsed.success) throw new MusicRenditionTransferError();
    const envelope = value as RenditionTransferEnvelope;
    const { integrity, ...payload } = envelope;
    const { binding } = envelope;
    const descriptor = binding.quality.descriptor;
    if (
      evidenceHash(payload) !== integrity ||
      envelope.destination !== `mediarr/${envelope.batchId}` ||
      descriptor.entityId !== binding.albumIdentityId ||
      descriptor.editionId !== binding.editionId ||
      descriptor.libraryId !== binding.root.id ||
      descriptor.representationId !== binding.representationId ||
      binding.quality.context.year !== binding.releaseYear ||
      JSON.stringify(envelope.policy) !== JSON.stringify(renditionPolicy(binding)) ||
      binding.revision !==
        evidenceHash({
          version: 2,
          representationId: binding.representationId,
          contentRevision: binding.contentRevision,
          configurationRevision: binding.configurationRevision,
          policyRevision: binding.quality.revision,
        })
    )
      throw new MusicRenditionTransferError();
    return envelope;
  } catch {
    throw new MusicRenditionTransferError();
  }
}
function requireRenditionAuthorityShape(authority: SoulseekRenditionTransferAuthority): void {
  if (
    typeof authority?.assertActive !== "function" ||
    typeof authority.authorizeMutate !== "function"
  )
    throw new MusicRenditionTransferError();
}
async function requireRenditionMutation(
  db: Db,
  authority: SoulseekRenditionTransferAuthority
): Promise<void> {
  requireRenditionAuthorityShape(authority);
  await authority.assertActive(db);
  assertCapability(await authority.authorizeMutate(db), "DB_MUTATE", "music.rendition.transfer");
  await authority.assertActive(db);
}

/**
 * Durable Soulseek transfer manager — the restart-safe outer loop. A transfer is persisted
 * (soulseek_transfers) with its immutable candidate and target album, so `pollOnce` can resume
 * after a process restart. It enqueues via the executor, tracks the transport lifecycle, and on
 * completion runs the truth-first JOURNALED import. A vanished peer / errored transfer is a normal
 * failure (recorded in peer history) — the manager never crashes and never loops the same peer;
 * the caller (Hunt) selects the next candidate.
 */
export class SoulseekTransferManager {
  readonly #peers: PeerHistoryStore;
  constructor(
    private readonly db: Db,
    private readonly executor: SlskdDownloadExecutor
  ) {
    this.#peers = new PeerHistoryStore(db);
  }

  /** Starts a durable transfer for a selected candidate and enqueues it via slskd. Returns the id. */
  async start(input: {
    resourceRef: string;
    albumIdentityId: string;
    candidate: PeerCandidate;
    snapshotId?: string;
    correlationId?: string;
    binding?: MusicImportBinding;
    policy?: SoulseekImportPolicy;
    qualityPolicy?: MusicQualityEvidence;
    assertActive?: () => Promise<void>;
  }): Promise<string> {
    const id = randomUUID();
    const now = nowIso();
    const prepared = this.executor.prepare();
    const binding =
      input.binding ?? (await captureMusicImportBinding(this.db, input.albumIdentityId));
    if (binding.albumIdentityId !== input.albumIdentityId)
      throw new Error("Music transfer target does not match its album");
    const policy = {
      requireLossless: true,
      preserveSource: false,
      ...input.policy,
      allowUpgrade: false,
    };
    const qualityPolicy = input.qualityPolicy ?? (await readMusicQualityPolicy(this.db, binding));
    await assertMusicQualityPolicy(this.db, binding, qualityPolicy);
    await input.assertActive?.();
    await withMusicEditionWrite(this.db, binding.editionId, async (trx) => {
      await assertMusicImportBinding(trx, binding);
      await assertMusicQualityPolicy(trx, binding, qualityPolicy);
      await trx
        .insertInto("soulseek_transfers")
        .values({
          id,
          resource_ref: input.resourceRef,
          album_identity_id: input.albumIdentityId,
          snapshot_id: input.snapshotId ?? null,
          username: input.candidate.username,
          candidate: JSON.stringify({
            version: 2,
            candidate: input.candidate,
            batchId: prepared.batchId,
            destination: prepared.destination,
            binding,
            policy,
            qualityPolicy,
          }),
          state: "queued",
          completed_path: null,
          error: null,
          correlation_id: input.correlationId ?? null,
          created_at: now,
          updated_at: now,
        })
        .execute();
    });
    let admissionRefused = false;
    const beforeEnqueue = async () => {
      try {
        await assertMusicImportBinding(this.db, binding);
        await input.assertActive?.();
        await assertMusicQualityPolicy(this.db, binding, qualityPolicy);
      } catch (error) {
        admissionRefused = true;
        throw error;
      }
    };
    try {
      await beforeEnqueue();
      await this.executor.start(input.candidate, prepared, beforeEnqueue);
      await this.db
        .updateTable("soulseek_transfers")
        .set({
          state: "downloading",
          updated_at: nowIso(),
        })
        .where("id", "=", id)
        .execute();
    } catch (err) {
      if (admissionRefused) {
        await this.#set(id, {
          state: "needs_review",
          error: `Music download admission changed: ${(err as Error).message}`,
        });
        return id;
      }
      await this.#set(id, { state: "failed", error: (err as Error).message });
      await this.#peers.record(input.candidate.username, "failure");
    }
    return id;
  }

  /** Separate v3 path: prepared evidence never supplies effect authority. */
  async startRendition(input: SoulseekRenditionTransferInput): Promise<string> {
    requireRenditionAuthorityShape(input);
    const allowed = [
      "resourceRef",
      "albumIdentityId",
      "candidate",
      "binding",
      "assertActive",
      "authorizeMutate",
      "authorizeDownload",
      "snapshotId",
      "correlationId",
    ];
    if (
      typeof input.authorizeDownload !== "function" ||
      this.db.isTransaction ||
      Object.keys(input).some((key) => !allowed.includes(key)) ||
      (input.snapshotId !== undefined && !renditionUuid.safeParse(input.snapshotId).success) ||
      (input.correlationId !== undefined &&
        !renditionText(256).safeParse(input.correlationId).success)
    )
      throw new MusicRenditionTransferError();
    const prepared = this.executor.prepare();
    let raw: string;
    try {
      const payload = {
        version: 3 as const,
        candidate: input.candidate,
        ...prepared,
        binding: input.binding,
        policy: renditionPolicy(input.binding),
      };
      raw = JSON.stringify({ ...payload, integrity: evidenceHash(payload) });
    } catch {
      throw new MusicRenditionTransferError();
    }
    const envelope = parseRenditionTransferEnvelope(raw);
    const { binding, candidate } = envelope;
    const batch = Object.freeze({ batchId: envelope.batchId, destination: envelope.destination });
    if (
      input.resourceRef !== `music-rendition:${binding.representationId}` ||
      input.albumIdentityId !== binding.albumIdentityId
    )
      throw new MusicRenditionTransferError();
    const id = randomUUID(),
      now = nowIso();
    await this.#renditionWrite(binding, input, async (trx) => {
      await assertMusicRenditionBinding(trx, binding);
      const existing = await trx
        .selectFrom("soulseek_transfers")
        .select("id")
        .where("resource_ref", "=", input.resourceRef)
        .where("state", "in", ["queued", "downloading", "completed", "needs_review"])
        .executeTakeFirst();
      if (existing) throw new MusicRenditionTransferError();
      const occupied = await trx
        .selectFrom("music_representation_files")
        .select("track_id")
        .where("representation_id", "=", binding.representationId)
        .limit(10_001)
        .execute();
      if (occupied.length > 10_000) throw new MusicRenditionTransferError();
      const occupiedIds = new Set(occupied.map((row) => row.track_id));
      const wanted = binding.tracks.filter((track) => !occupiedIds.has(track.id));
      if (
        !wanted.length ||
        !rankSoulseekCandidates(
          [candidate],
          wanted,
          { ...binding.quality.policy, renditionTarget: binding.audioGoal },
          undefined,
          binding.tracks,
          { artist: binding.artist, title: binding.title }
        ).winner
      )
        throw new MusicRenditionTransferError();
      await requireRenditionMutation(trx, input);
      assertCapability(
        await input.authorizeDownload(trx),
        "ACQUISITION",
        "music.rendition.download"
      );
      await requireRenditionMutation(trx, input);
      await assertMusicRenditionBinding(trx, binding);
      await trx
        .insertInto("soulseek_transfers")
        .values({
          id,
          resource_ref: input.resourceRef,
          album_identity_id: binding.albumIdentityId,
          snapshot_id: input.snapshotId ?? null,
          username: candidate.username,
          candidate: raw,
          state: "queued",
          completed_path: null,
          error: null,
          correlation_id: input.correlationId ?? null,
          created_at: now,
          updated_at: now,
        })
        .execute();
    });
    try {
      // Persist first, then hold the scoped frame through the actual HTTP dispatch callback.
      await this.#renditionWrite(binding, input, async (trx) => {
        const beforeEnqueue = async () => {
          await assertMusicRenditionBinding(trx, binding);
          await requireRenditionMutation(trx, input);
          assertCapability(
            await input.authorizeDownload(trx),
            "ACQUISITION",
            "music.rendition.download"
          );
          await requireRenditionMutation(trx, input);
          await assertMusicRenditionBinding(trx, binding);
          let query = trx
            .selectFrom("soulseek_transfers")
            .select(["state", "correlation_id"])
            .select(boundedRenditionCandidate(trx))
            .where("id", "=", id)
            .where("resource_ref", "=", input.resourceRef)
            .where("album_identity_id", "=", binding.albumIdentityId)
            .where("username", "=", candidate.username)
            .where("completed_path", "is", null);
          if (isPostgresDb(trx)) query = query.forUpdate().noWait();
          const row = await query.executeTakeFirst();
          if (
            !row ||
            row.candidate !== raw ||
            row.state !== "queued" ||
            row.correlation_id !== (input.correlationId ?? null)
          )
            throw new MusicRenditionTransferError();
          await requireRenditionMutation(trx, input);
        };
        await beforeEnqueue();
        await this.executor.start(candidate, batch, beforeEnqueue);
        await requireRenditionMutation(trx, input);
        await trx
          .updateTable("soulseek_transfers")
          .set({ state: "downloading", updated_at: nowIso() })
          .where("id", "=", id)
          .where("candidate", "=", raw)
          .where("state", "=", "queued")
          .execute();
      });
    } catch {
      // An uncertain remote acceptance must not permit another acquisition of the same slot.
      await this.#renditionSet(id, envelope, input, {
        state: "needs_review",
        error: "Music rendition download requires review",
      }).catch(() => undefined);
    }
    return id;
  }

  /** Private v4 continuation: the prepared binding remains immutable while desired state owns the one-track goal. */
  async startDesiredRendition(input: SoulseekDesiredRenditionTransferInput): Promise<string> {
    requireRenditionAuthorityShape(input);
    const allowed = [
      "resourceRef",
      "albumIdentityId",
      "candidate",
      "binding",
      "desiredBinding",
      "assertActive",
      "authorizeMutate",
      "authorizeDownload",
      "snapshotId",
      "correlationId",
      "signal",
    ];
    if (
      typeof input.authorizeDownload !== "function" ||
      this.db.isTransaction ||
      Object.keys(input).some((key) => !allowed.includes(key)) ||
      (input.snapshotId !== undefined && !renditionUuid.safeParse(input.snapshotId).success) ||
      !renditionText(256).safeParse(input.correlationId).success ||
      !input.correlationId.startsWith("music-rendition-desired-job:") ||
      !renditionUuid.safeParse(input.correlationId.slice("music-rendition-desired-job:".length))
        .success
    )
      throw new MusicRenditionTransferError();
    let desired: MusicDesiredRenditionBinding;
    let raw: string;
    input = Object.freeze({ ...input });
    try {
      desired = validateSavedMusicDesiredRenditionBinding(input.desiredBinding);
      if (
        JSON.stringify(desired.preparedBinding) !== JSON.stringify(input.binding) ||
        input.resourceRef !== `music-rendition-desired:${input.binding.representationId}` ||
        input.albumIdentityId !== input.binding.albumIdentityId
      )
        throw new MusicRenditionTransferError();
      raw = serializeDesiredRenditionTransferEnvelope(desired, input.candidate);
    } catch {
      throw new MusicRenditionTransferError();
    }
    const envelope = parseDesiredRenditionTransferEnvelope(raw);
    const { binding, desiredBinding, candidate } = envelope;
    const executionJobId = input.correlationId.slice("music-rendition-desired-job:".length);
    const readExecution = (trx: Db) =>
      trx
        .selectFrom("jobs")
        .select([
          "type",
          "status",
          "resource_ref",
          "payload",
          "idempotency_key",
          "correlation_id",
          "execution_generation",
          "worker_id",
          "cancel_requested",
          "lease_expires_at",
        ])
        .where("id", "=", executionJobId)
        .executeTakeFirst();
    const execution = await readExecution(this.db);
    const assertExecution = async (trx: Db) => {
      const current = await readExecution(trx);
      if (input.signal?.aborted) throw new MusicRenditionTransferError();
      if (!execution && !current) return;
      if (
        !execution ||
        !current ||
        current.type !== "music.rendition.desired.acquire" ||
        current.status !== "running" ||
        current.cancel_requested !== 0 ||
        current.resource_ref !== input.resourceRef ||
        current.execution_generation < 1 ||
        !current.lease_expires_at ||
        Date.parse(current.lease_expires_at) <= Date.now() ||
        !Number.isFinite(Date.parse(current.lease_expires_at)) ||
        current.execution_generation !== execution.execution_generation ||
        current.worker_id !== execution.worker_id ||
        current.payload !== execution.payload ||
        current.idempotency_key !== execution.idempotency_key ||
        current.correlation_id !== execution.correlation_id
      )
        throw new MusicRenditionTransferError();
    };
    const batch = Object.freeze({ batchId: envelope.batchId, destination: envelope.destination });
    const id = randomUUID(),
      now = nowIso();
    const assertFresh = async (trx: Db) => {
      await assertMusicRenditionBinding(trx, binding);
      await assertFreshMusicDesiredRenditionBinding(trx, desiredBinding);
    };
    const assertSlot = async (trx: Db) => {
      const occupied = await trx
        .selectFrom("music_representation_files")
        .select("track_id")
        .where("representation_id", "=", binding.representationId)
        .limit(10_001)
        .execute();
      if (occupied.length > 10_000 || occupied.some((row) => row.track_id === envelope.trackId))
        throw new MusicRenditionTransferError();
      const winner = rankSoulseekCandidates(
        [candidate],
        [desiredBinding.track],
        { ...desiredBinding.quality.policy, renditionTarget: desiredBinding.audioGoal },
        undefined,
        binding.tracks,
        { artist: binding.artist, title: binding.title }
      ).winner;
      if (!winner || winner.completeness.matchedTracks !== 1 || !winner.completeness.complete)
        throw new MusicRenditionTransferError();
    };
    const history = await this.db
      .selectFrom("soulseek_transfers")
      .select(["id", "state"])
      .where("resource_ref", "=", input.resourceRef)
      .orderBy("id")
      .limit(MAX_DESIRED_RECEIPT_ADMISSIONS + 1)
      .execute();
    if (history.length > MAX_DESIRED_RECEIPT_ADMISSIONS) throw new MusicRenditionTransferError();
    const proofs: DesiredReceiptAdmission[] = [];
    for (const row of history) {
      if (!["completed", "needs_review", "imported"].includes(row.state))
        throw new MusicRenditionTransferError();
      const proof = await captureDesiredReceiptAdmission(this.db, row.id);
      if (!proof) throw new MusicRenditionTransferError();
      proofs.push(proof);
      if (!withinDesiredReceiptAdmissionBudget(proofs)) throw new MusicRenditionTransferError();
    }
    const assertHistory = async (trx: Db) => {
      let query = trx
        .selectFrom("soulseek_transfers")
        .select(["id", "state"])
        .where("resource_ref", "=", input.resourceRef)
        .where("id", "!=", id)
        .orderBy("id")
        .limit(MAX_DESIRED_RECEIPT_ADMISSIONS + 1);
      if (isPostgresDb(trx)) query = query.forUpdate().noWait();
      const current = await query.execute();
      if (
        JSON.stringify(current) !== JSON.stringify(history) ||
        !(await verifyDesiredReceiptAdmissions(trx, proofs))
      )
        throw new MusicRenditionTransferError();
      // Receipt verification may outlast a lease; no effect callback runs after its evidence.
      await assertExecution(trx);
    };
    await this.#desiredWrite(binding, input, async (trx) => {
      await assertFresh(trx);
      await assertHistory(trx);
      await assertSlot(trx);
      await requireRenditionMutation(trx, input);
      assertCapability(
        await input.authorizeDownload(trx),
        "ACQUISITION",
        "music.rendition.download"
      );
      await requireRenditionMutation(trx, input);
      await assertFresh(trx);
      await assertSlot(trx);
      await assertHistory(trx);
      await trx
        .insertInto("soulseek_transfers")
        .values({
          id,
          resource_ref: input.resourceRef,
          album_identity_id: binding.albumIdentityId,
          snapshot_id: input.snapshotId ?? null,
          username: candidate.username,
          candidate: raw,
          state: "queued",
          completed_path: null,
          error: null,
          correlation_id: input.correlationId,
          created_at: now,
          updated_at: now,
        })
        .execute();
    });
    try {
      await this.#desiredWrite(binding, input, async (trx) => {
        const beforeEnqueue = async () => {
          await requireRenditionMutation(trx, input);
          assertCapability(
            await input.authorizeDownload(trx),
            "ACQUISITION",
            "music.rendition.download"
          );
          await requireRenditionMutation(trx, input);
          await assertFresh(trx);
          await assertSlot(trx);
          let query = trx
            .selectFrom("soulseek_transfers")
            .select(["state", "correlation_id"])
            .select(boundedRenditionCandidate(trx))
            .where("id", "=", id)
            .where("resource_ref", "=", input.resourceRef)
            .where("album_identity_id", "=", binding.albumIdentityId)
            .where("username", "=", candidate.username)
            .where("completed_path", "is", null);
          if (isPostgresDb(trx)) query = query.forUpdate().noWait();
          const row = await query.executeTakeFirst();
          if (
            !row ||
            row.candidate !== raw ||
            row.state !== "queued" ||
            row.correlation_id !== input.correlationId
          )
            throw new MusicRenditionTransferError();
          await requireRenditionMutation(trx, input);
          await assertFresh(trx);
          await assertSlot(trx);
          const currentRow = await query.executeTakeFirst();
          if (
            !currentRow ||
            currentRow.candidate !== raw ||
            currentRow.state !== "queued" ||
            currentRow.correlation_id !== input.correlationId
          )
            throw new MusicRenditionTransferError();
          await assertHistory(trx);
        };
        await beforeEnqueue();
        await this.executor.start(candidate, batch, beforeEnqueue);
        await requireRenditionMutation(trx, input);
        await assertFresh(trx);
        let finalQuery = trx
          .selectFrom("soulseek_transfers")
          .select(["state", "correlation_id", "completed_path"])
          .select(boundedRenditionCandidate(trx))
          .where("id", "=", id)
          .where("resource_ref", "=", input.resourceRef)
          .where("album_identity_id", "=", binding.albumIdentityId)
          .where("username", "=", candidate.username);
        if (isPostgresDb(trx)) finalQuery = finalQuery.forUpdate().noWait();
        const finalRow = await finalQuery.executeTakeFirst();
        await assertHistory(trx);
        if (
          !finalRow ||
          finalRow.candidate !== raw ||
          finalRow.state !== "queued" ||
          finalRow.completed_path !== null ||
          finalRow.correlation_id !== input.correlationId
        )
          throw new MusicRenditionTransferError();
        await trx
          .updateTable("soulseek_transfers")
          .set({ state: "downloading", updated_at: nowIso() })
          .where("id", "=", id)
          .where("candidate", "=", raw)
          .where("state", "=", "queued")
          .execute();
      });
    } catch {
      await this.#desiredSet(id, envelope, input, {
        state: "needs_review",
        error: "Music desired rendition download requires review",
      }).catch(() => undefined);
    }
    return id;
  }

  async pollRenditionOnce(
    id: string,
    importService: SoulseekRenditionImporter,
    authority: SoulseekRenditionTransferAuthority
  ): Promise<{ state: string; import?: SoulseekImportResult }> {
    requireRenditionAuthorityShape(authority);
    if (!renditionUuid.safeParse(id).success || this.db.isTransaction)
      throw new MusicRenditionTransferError();
    const row = await this.db
      .selectFrom("soulseek_transfers")
      .select(["id", "resource_ref", "album_identity_id", "username", "state", "completed_path"])
      .select(boundedRenditionCandidate(this.db))
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) return { state: "missing" };
    let envelope: RenditionTransferEnvelope;
    try {
      if (row.candidate === null) throw new MusicRenditionTransferError();
      envelope = parseRenditionTransferEnvelope(row.candidate);
      if (
        row.resource_ref !== `music-rendition:${envelope.binding.representationId}` ||
        row.album_identity_id !== envelope.binding.albumIdentityId ||
        row.username !== envelope.candidate.username ||
        (row.completed_path !== null && row.completed_path !== envelope.destination)
      )
        throw new MusicRenditionTransferError();
    } catch {
      return { state: "needs_review" };
    }
    if (row.state === "failed") return { state: "failed" };
    const { candidate, binding, batchId, destination, policy } = envelope;
    const completed =
      ["completed", "needs_review", "imported"].includes(row.state) &&
      row.completed_path === destination;
    let receiptOnly = row.state === "imported";
    if (receiptOnly && (!completed || !importService.reconcileRenditionTransfer))
      return { state: "needs_review" };
    if (!receiptOnly)
      try {
        await this.#renditionWrite(binding, authority, (trx) =>
          assertMusicRenditionBinding(trx, binding)
        );
      } catch {
        if (!completed || !importService.reconcileRenditionTransfer) {
          await this.#renditionSet(id, envelope, authority, {
            state: "needs_review",
            error: "Music rendition evidence or authority changed",
          }).catch(() => undefined);
          return { state: "needs_review" };
        }
        receiptOnly = true;
      }
    if (!completed) {
      if (row.state === "needs_review" || !["queued", "downloading"].includes(row.state))
        return { state: "needs_review" };
      let status;
      try {
        status = await this.executor.poll(candidate, batchId, async () => {
          await this.#renditionWrite(binding, authority, (trx) =>
            assertMusicRenditionBinding(trx, binding)
          );
          await requireRenditionMutation(this.db, authority);
        });
      } catch {
        await this.#renditionSet(id, envelope, authority, {
          state: "needs_review",
          error: "Music rendition transport requires review",
        }).catch(() => undefined);
        return { state: "needs_review" };
      }
      if (status.state === "completed") {
        const expected = candidate.files.filter(
          (file) => file.extension && AUDIO_EXT.has(file.extension)
        );
        const finished = new Set(status.completedFiles);
        if (
          !expected.length ||
          status.completedFiles.length !== expected.length ||
          finished.size !== expected.length ||
          expected.some((file) => !finished.has(file.filename))
        ) {
          await this.#renditionSet(id, envelope, authority, {
            state: "needs_review",
            error: "Music rendition batch lacks complete saved-file coverage",
          }).catch(() => undefined);
          return { state: "needs_review" };
        }
      }
      const patch =
        status.state === "completed"
          ? { state: "completed", completed_path: destination }
          : ["errored", "peer-offline"].includes(status.state)
            ? { state: "failed", error: "Music rendition transport failed" }
            : { state: "downloading" };
      try {
        await this.#renditionSet(
          id,
          envelope,
          authority,
          patch,
          true,
          status.state === "peer-offline"
            ? "offline"
            : status.state === "errored"
              ? "failure"
              : undefined
        );
      } catch {
        await this.#renditionSet(id, envelope, authority, {
          state: "needs_review",
          error: "Music rendition evidence or authority changed during polling",
        }).catch(() => undefined);
        return { state: "needs_review" };
      }
      if (patch.state === "failed") return { state: "failed" };
      if (status.state !== "completed") return { state: status.state };
    }
    let result: SoulseekImportResult;
    try {
      // The importer owns receipt proof and independently gates every new physical/metadata effect.
      const input = {
        resourceRef: row.resource_ref,
        albumIdentityId: row.album_identity_id,
        completedPath: destination,
        policy,
        binding,
        transferId: id,
      };
      result = receiptOnly
        ? await importService.reconcileRenditionTransfer!(input)
        : await importService.importRenditionTransfer(input);
    } catch {
      await this.#renditionSet(id, envelope, authority, {
        state: "needs_review",
        error: "Music rendition import requires review",
      }).catch(() => undefined);
      return { state: "needs_review" };
    }
    const state =
      result.status === "imported" || result.status === "partial"
        ? "imported"
        : result.status === "needs_review"
          ? "needs_review"
          : "failed";
    if (row.state === "imported") return { state, import: result };
    await this.#renditionSet(
      id,
      envelope,
      authority,
      { state, error: state === "imported" ? null : "Music rendition import requires review" },
      false,
      state === "imported" && row.state !== "imported" ? "success" : undefined
    ).catch(() => undefined);
    return { state, import: result };
  }

  async pollDesiredRenditionOnce(
    id: string,
    importer: SoulseekDesiredRenditionImporter,
    authority: SoulseekRenditionTransferAuthority
  ): Promise<{ state: string; import?: SoulseekImportResult }> {
    requireRenditionAuthorityShape(authority);
    authority = Object.freeze({ ...authority });
    if (!renditionUuid.safeParse(id).success || this.db.isTransaction)
      throw new MusicRenditionTransferError();
    const row = await this.db
      .selectFrom("soulseek_transfers")
      .select([
        "id",
        "resource_ref",
        "album_identity_id",
        "username",
        "state",
        "completed_path",
        "correlation_id",
      ])
      .select(boundedRenditionCandidate(this.db))
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) return { state: "missing" };
    let envelope: DesiredRenditionTransferEnvelope;
    try {
      if (row.candidate === null) throw new MusicRenditionTransferError();
      envelope = parseDesiredRenditionTransferEnvelope(row.candidate);
      if (
        row.resource_ref !== `music-rendition-desired:${envelope.binding.representationId}` ||
        row.album_identity_id !== envelope.binding.albumIdentityId ||
        row.username !== envelope.candidate.username ||
        !row.correlation_id?.startsWith("music-rendition-desired-job:") ||
        !renditionUuid.safeParse(row.correlation_id.slice("music-rendition-desired-job:".length))
          .success ||
        (row.completed_path !== null && row.completed_path !== envelope.destination)
      )
        throw new MusicRenditionTransferError();
    } catch {
      return { state: "needs_review" };
    }
    if (row.state === "failed") return { state: "failed" };
    const { binding, desiredBinding, candidate, batchId, destination } = envelope;
    const completed =
      ["completed", "needs_review", "imported"].includes(row.state) &&
      row.completed_path === destination;
    if (completed) {
      const proof = await importer
        .reconcileDesiredRenditionTransfer({ transferId: id })
        .catch(() => null);
      if (
        proof?.status === "imported" &&
        proof.fulfilled.length === 1 &&
        proof.fulfilled[0]!.trackId === envelope.trackId
      )
        return { state: "imported", import: proof };
      if (row.state === "imported") return { state: "needs_review" };
    }
    let receiptOnly = row.state === "imported";
    if (receiptOnly && !completed) return { state: "needs_review" };
    if (!receiptOnly) {
      try {
        await this.#desiredWrite(binding, authority, async (trx) => {
          await assertMusicRenditionBinding(trx, binding);
          await assertFreshMusicDesiredRenditionBinding(trx, desiredBinding);
        });
      } catch {
        if (!completed) {
          await this.#desiredSet(id, envelope, authority, {
            state: "needs_review",
            error: "Desired Music evidence changed",
          }).catch(() => undefined);
          return { state: "needs_review" };
        }
        receiptOnly = true;
      }
    }
    if (!completed) {
      if (!["queued", "downloading", "needs_review"].includes(row.state))
        return { state: "needs_review" };
      let status;
      try {
        status = await this.executor.poll(candidate, batchId, async () => {
          await this.#desiredWrite(binding, authority, async (trx) => {
            await assertMusicRenditionBinding(trx, binding);
            await assertFreshMusicDesiredRenditionBinding(trx, desiredBinding);
            const current = await trx
              .selectFrom("soulseek_transfers")
              .select([
                "resource_ref",
                "album_identity_id",
                "username",
                "state",
                "completed_path",
                "correlation_id",
              ])
              .select(boundedRenditionCandidate(trx))
              .where("id", "=", id)
              .executeTakeFirst();
            if (
              !current ||
              current.candidate !== row.candidate ||
              current.resource_ref !== row.resource_ref ||
              current.album_identity_id !== row.album_identity_id ||
              current.username !== row.username ||
              current.state !== row.state ||
              current.completed_path !== row.completed_path ||
              current.correlation_id !== row.correlation_id
            )
              throw new MusicRenditionTransferError();
          });
        });
      } catch {
        await this.#desiredSet(id, envelope, authority, {
          state: "needs_review",
          error: "Desired Music transport requires review",
        }).catch(() => undefined);
        return { state: "needs_review" };
      }
      const audio = candidate.files.filter(
        (file) => file.extension && AUDIO_EXT.has(file.extension)
      );
      if (
        status.state === "completed" &&
        (audio.length !== 1 ||
          status.completedFiles.length !== 1 ||
          status.completedFiles[0] !== audio[0]!.filename)
      ) {
        await this.#desiredSet(id, envelope, authority, {
          state: "needs_review",
          error: "Desired Music batch is not one complete track",
        }).catch(() => undefined);
        return { state: "needs_review" };
      }
      const patch =
        status.state === "completed"
          ? { state: "completed", completed_path: destination }
          : status.state === "peer-offline"
            ? { state: "needs_review", error: "Desired Music transport is unresolved" }
            : status.state === "errored"
              ? { state: "failed", error: "Desired Music transport failed" }
              : { state: "downloading" };
      try {
        await this.#desiredSet(id, envelope, authority, patch, true);
      } catch {
        return { state: "needs_review" };
      }
      if (patch.state === "failed") return { state: "failed" };
      if (status.state !== "completed") return { state: status.state };
    }
    let result: SoulseekImportResult;
    try {
      result = receiptOnly
        ? await importer.reconcileDesiredRenditionTransfer({ transferId: id })
        : await importer.importDesiredRenditionTransfer({ transferId: id });
    } catch {
      return { state: "needs_review" };
    }
    if (
      result.status === "imported" &&
      result.fulfilled.length === 1 &&
      result.fulfilled[0]!.trackId === envelope.trackId
    ) {
      const proof = await importer
        .reconcileDesiredRenditionTransfer({ transferId: id })
        .catch(() => null);
      if (
        proof?.status === "imported" &&
        proof.fulfilled.length === 1 &&
        proof.fulfilled[0]!.trackId === envelope.trackId
      )
        return { state: "imported", import: proof };
      return { state: "needs_review" };
    }
    const state = "needs_review";
    if (row.state !== "imported" && !receiptOnly)
      await this.#desiredSet(id, envelope, authority, {
        state,
        error: "Desired Music import requires review",
      }).catch(() => undefined);
    return { state, import: result };
  }

  async #renditionWrite<T>(
    binding: MusicRenditionBinding,
    authority: SoulseekRenditionTransferAuthority,
    edit: (trx: Db) => Promise<T>,
    trailingAuthority = true
  ): Promise<T> {
    await requireRenditionMutation(this.db, authority);
    return withMusicRepresentationWrite(
      this.db,
      {
        albumId: binding.albumIdentityId,
        editionId: binding.editionId,
        representationId: binding.representationId,
      },
      async (trx) => {
        await requireRenditionMutation(trx, authority);
        const result = await edit(trx);
        if (trailingAuthority) await requireRenditionMutation(trx, authority);
        return result;
      }
    );
  }

  // Desired callers revalidate after their final authority callback. No callback may mutate that proof afterward.
  async #desiredWrite<T>(
    binding: MusicRenditionBinding,
    authority: SoulseekRenditionTransferAuthority,
    edit: (trx: Db) => Promise<T>
  ): Promise<T> {
    return this.#renditionWrite(binding, authority, edit, false);
  }

  async #desiredSet(
    id: string,
    envelope: DesiredRenditionTransferEnvelope,
    authority: SoulseekRenditionTransferAuthority,
    patch: Partial<{ state: string; completed_path: string; error: string | null }>,
    assertBinding = false
  ): Promise<void> {
    await this.#desiredWrite(envelope.binding, authority, async (trx) => {
      if (assertBinding) {
        await assertMusicRenditionBinding(trx, envelope.binding);
        await assertFreshMusicDesiredRenditionBinding(trx, envelope.desiredBinding);
      }
      let query = trx
        .selectFrom("soulseek_transfers")
        .select(["state", "completed_path", "correlation_id"])
        .select(boundedRenditionCandidate(trx))
        .where("id", "=", id)
        .where("resource_ref", "=", `music-rendition-desired:${envelope.binding.representationId}`)
        .where("album_identity_id", "=", envelope.binding.albumIdentityId)
        .where("username", "=", envelope.candidate.username);
      if (isPostgresDb(trx)) query = query.forUpdate().noWait();
      const row = await query.executeTakeFirst();
      if (
        !row ||
        row.candidate !== JSON.stringify(envelope) ||
        !row.correlation_id?.startsWith("music-rendition-desired-job:") ||
        !renditionUuid.safeParse(row.correlation_id.slice("music-rendition-desired-job:".length))
          .success ||
        (row.completed_path !== null && row.completed_path !== envelope.destination) ||
        row.state === "failed"
      )
        throw new MusicRenditionTransferError();
      if (row.state === "imported") return;
      if (
        assertBinding &&
        !["queued", "downloading", "completed", "needs_review"].includes(row.state)
      )
        throw new MusicRenditionTransferError();
      await requireRenditionMutation(trx, authority);
      await assertMusicRenditionBinding(trx, envelope.binding);
      if (assertBinding)
        await assertFreshMusicDesiredRenditionBinding(trx, envelope.desiredBinding);
      let finalQuery = trx
        .selectFrom("soulseek_transfers")
        .select(["state", "completed_path", "correlation_id"])
        .select(boundedRenditionCandidate(trx))
        .where("id", "=", id)
        .where("resource_ref", "=", `music-rendition-desired:${envelope.binding.representationId}`)
        .where("album_identity_id", "=", envelope.binding.albumIdentityId)
        .where("username", "=", envelope.candidate.username);
      if (isPostgresDb(trx)) finalQuery = finalQuery.forUpdate().noWait();
      const finalRow = await finalQuery.executeTakeFirst();
      if (
        !finalRow ||
        finalRow.candidate !== JSON.stringify(envelope) ||
        finalRow.state !== row.state ||
        finalRow.correlation_id !== row.correlation_id ||
        (finalRow.completed_path !== null && finalRow.completed_path !== envelope.destination)
      )
        throw new MusicRenditionTransferError();
      await trx
        .updateTable("soulseek_transfers")
        .set({ ...patch, updated_at: nowIso() })
        .where("id", "=", id)
        .where("resource_ref", "=", `music-rendition-desired:${envelope.binding.representationId}`)
        .where("candidate", "=", JSON.stringify(envelope))
        .execute();
    });
  }

  async #renditionSet(
    id: string,
    envelope: RenditionTransferEnvelope,
    authority: SoulseekRenditionTransferAuthority,
    patch: Partial<{ state: string; completed_path: string; error: string | null }>,
    assertBinding = false,
    peerResult?: "offline" | "failure" | "success"
  ): Promise<void> {
    await this.#renditionWrite(envelope.binding, authority, async (trx) => {
      if (assertBinding) await assertMusicRenditionBinding(trx, envelope.binding);
      let query = trx
        .selectFrom("soulseek_transfers")
        .select(["state", "completed_path"])
        .select(boundedRenditionCandidate(trx))
        .where("id", "=", id)
        .where("resource_ref", "=", `music-rendition:${envelope.binding.representationId}`)
        .where("album_identity_id", "=", envelope.binding.albumIdentityId)
        .where("username", "=", envelope.candidate.username);
      if (isPostgresDb(trx)) query = query.forUpdate().noWait();
      const row = await query.executeTakeFirst();
      if (
        !row ||
        row.candidate === null ||
        (row.completed_path !== null && row.completed_path !== envelope.destination) ||
        JSON.stringify(parseRenditionTransferEnvelope(row.candidate)) !== JSON.stringify(envelope)
      )
        throw new MusicRenditionTransferError();
      if (row.state === "imported") return;
      if (assertBinding && !["queued", "downloading"].includes(row.state))
        throw new MusicRenditionTransferError();
      if (
        row.state === "failed" ||
        (patch.state === "downloading" && ["completed", "needs_review"].includes(row.state))
      )
        throw new MusicRenditionTransferError();
      await requireRenditionMutation(trx, authority);
      await trx
        .updateTable("soulseek_transfers")
        .set({ ...patch, updated_at: nowIso() })
        .where("id", "=", id)
        .execute();
      if (peerResult)
        await new PeerHistoryStore(trx).record(envelope.candidate.username, peerResult);
    });
  }

  /** Active transfers a restart must resume (queued/downloading). */
  async active(): Promise<{ id: string }[]> {
    return this.db
      .selectFrom("soulseek_transfers")
      .select(["id"])
      .where("state", "in", ["queued", "downloading", "completed", "needs_review"])
      .execute();
  }

  /** One durable execution association, including terminal partial imports. Never a discovery claim. */
  async forRenditionExecution(
    jobId: string,
    expected: Pick<
      MusicRenditionBinding,
      "albumIdentityId" | "editionId" | "representationId" | "revision"
    >
  ): Promise<{ id: string; username: string } | null> {
    if (
      !renditionUuid.safeParse(jobId).success ||
      !renditionHash.safeParse(expected.revision).success
    )
      throw new MusicRenditionTransferError();
    const rows = await this.db
      .selectFrom("soulseek_transfers")
      .select(["id", "resource_ref", "album_identity_id", "username", "completed_path"])
      .select(boundedRenditionCandidate(this.db))
      .where("correlation_id", "=", `music-rendition-job:${jobId}`)
      .limit(2)
      .execute();
    if (!rows.length) return null;
    if (rows.length !== 1) throw new MusicRenditionTransferError();
    const row = rows[0]!;
    if (row.candidate === null) throw new MusicRenditionTransferError();
    const envelope = parseRenditionTransferEnvelope(row.candidate),
      binding = envelope.binding;
    if (
      !renditionUuid.safeParse(row.id).success ||
      row.resource_ref !== `music-rendition:${expected.representationId}` ||
      row.album_identity_id !== expected.albumIdentityId ||
      row.username !== envelope.candidate.username ||
      (row.completed_path !== null && row.completed_path !== envelope.destination) ||
      binding.albumIdentityId !== expected.albumIdentityId ||
      binding.editionId !== expected.editionId ||
      binding.representationId !== expected.representationId ||
      binding.revision !== expected.revision
    )
      throw new MusicRenditionTransferError();
    return { id: row.id, username: row.username };
  }

  async forDesiredRenditionExecution(
    jobId: string,
    expected: {
      albumIdentityId: string;
      editionId: string;
      representationId: string;
      preparedRevision: string;
      desiredRevision: string;
      trackId: string;
    }
  ): Promise<{
    id: string;
    username: string;
    trackId: string;
    binding: MusicRenditionBinding;
    desiredBinding: MusicDesiredRenditionBinding;
    state: string;
    completedPath: string | null;
  } | null> {
    if (
      !renditionUuid.safeParse(jobId).success ||
      !renditionHash.safeParse(expected.preparedRevision).success ||
      !renditionHash.safeParse(expected.desiredRevision).success ||
      !renditionUuid.safeParse(expected.trackId).success
    )
      throw new MusicRenditionTransferError();
    const rows = await this.db
      .selectFrom("soulseek_transfers")
      .select(["id", "resource_ref", "album_identity_id", "username", "state", "completed_path"])
      .select(boundedRenditionCandidate(this.db))
      .where("correlation_id", "=", `music-rendition-desired-job:${jobId}`)
      .limit(2)
      .execute();
    if (!rows.length) return null;
    if (rows.length !== 1) throw new MusicRenditionTransferError();
    const row = rows[0]!;
    if (row.candidate === null) throw new MusicRenditionTransferError();
    const envelope = parseDesiredRenditionTransferEnvelope(row.candidate),
      b = envelope.binding,
      d = envelope.desiredBinding;
    if (
      !renditionUuid.safeParse(row.id).success ||
      row.resource_ref !== `music-rendition-desired:${expected.representationId}` ||
      row.album_identity_id !== expected.albumIdentityId ||
      row.username !== envelope.candidate.username ||
      (row.completed_path !== null && row.completed_path !== envelope.destination) ||
      b.albumIdentityId !== expected.albumIdentityId ||
      b.editionId !== expected.editionId ||
      b.representationId !== expected.representationId ||
      b.revision !== expected.preparedRevision ||
      d.revision !== expected.desiredRevision ||
      envelope.trackId !== expected.trackId ||
      d.target.albumIdentityId !== expected.albumIdentityId ||
      d.target.editionId !== expected.editionId ||
      d.target.representationId !== expected.representationId
    )
      throw new MusicRenditionTransferError();
    return {
      id: row.id,
      username: row.username,
      trackId: envelope.trackId,
      binding: envelope.binding,
      desiredBinding: envelope.desiredBinding,
      state: row.state,
      completedPath: row.completed_path,
    };
  }

  async activeFor(resourceRef: string): Promise<{ id: string; username: string } | null> {
    return (
      (await this.db
        .selectFrom("soulseek_transfers")
        .select(["id", "username"])
        .where("resource_ref", "=", resourceRef)
        .where("state", "in", ["queued", "downloading", "completed", "needs_review"])
        .orderBy("created_at", "desc")
        .executeTakeFirst()) ?? null
    );
  }

  /**
   * Advances ONE transfer: polls slskd; on completion runs the journaled import; on peer-offline/
   * error records the failure so Hunt picks the next candidate. Idempotent — safe to re-run after a
   * restart (an already-imported transfer is a no-op; the journal makes the import itself crash-safe).
   */
  async pollOnce(
    id: string,
    importService: SoulseekMusicImport,
    _policy?: SoulseekImportPolicy
  ): Promise<{ state: string; import?: SoulseekImportResult }> {
    const row = await this.db
      .selectFrom("soulseek_transfers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) return { state: "missing" };
    let stored: {
      version?: number;
      candidate?: PeerCandidate;
      batchId?: string;
      destination?: string;
      binding?: MusicImportBinding;
      policy?: SoulseekImportPolicy;
      qualityPolicy?: MusicQualityEvidence;
    };
    try {
      stored = JSON.parse(row.candidate);
    } catch {
      stored = {};
    }
    // The legacy entrypoint has no rendition authority and must remain a read-only refusal.
    if (row.resource_ref.startsWith("music-rendition:") || stored?.version === 3)
      return { state: "needs_review" };
    if (row.state === "imported") return { state: "imported" };
    if (row.state === "failed") return { state: "failed" };
    if (
      !stored ||
      stored.version !== 2 ||
      !stored.candidate ||
      !stored.batchId ||
      !stored.destination ||
      !stored.binding ||
      stored.binding.albumIdentityId !== row.album_identity_id ||
      typeof stored.policy?.requireLossless !== "boolean" ||
      stored.policy.allowUpgrade !== false
    ) {
      await this.#set(id, {
        state: "needs_review",
        error: "legacy or unbound Soulseek transfer requires review; no target is inferred",
      });
      return { state: "needs_review" };
    }
    const { candidate, batchId, destination, binding, policy } = stored;
    const locallyCompleted =
      ["completed", "needs_review"].includes(row.state) && row.completed_path === destination;
    try {
      await assertMusicImportBinding(this.db, binding);
    } catch (error) {
      // The importer may confirm existing terminal receipts before its strict binding guard.
      // It still refuses new physical work or pending metadata under a changed binding.
      if (!locallyCompleted) {
        await this.#set(id, { state: "needs_review", error: (error as Error).message });
        return { state: "needs_review" };
      }
    }

    if (row.state === "needs_review" && !row.completed_path) return { state: "needs_review" };
    // Let the importer reconcile complete receipts before its own physical-policy guard. A
    // changed/missing policy still holds the transfer before probing, planning or writing files.
    if (!locallyCompleted) {
      try {
        await assertMusicQualityPolicy(this.db, binding, stored.qualityPolicy);
      } catch {
        await this.#set(id, {
          state: "needs_review",
          error: "Music quality policy changed or its evidence is missing; review the transfer",
        });
        return { state: "needs_review" };
      }
    }
    const status = locallyCompleted
      ? { state: "completed" as const }
      : await this.executor.poll(candidate, batchId);
    if (status.state === "peer-offline") {
      await this.#set(id, { state: "failed", error: status.error ?? "peer offline" });
      await this.#peers.record(candidate.username, "offline");
      return { state: "failed" };
    }
    if (status.state === "errored") {
      await this.#set(id, { state: "failed", error: status.error ?? "transfer errored" });
      await this.#peers.record(candidate.username, "failure");
      return { state: "failed" };
    }
    if (status.state !== "completed") {
      await this.#set(id, { state: "downloading" });
      return { state: status.state };
    }

    // completed → import only the Mediarr-controlled relative batch destination. Peer filenames
    // remain matching evidence and never become host filesystem paths.
    const completedPath = destination;
    await this.#set(id, { state: "completed", completed_path: completedPath });
    let result: SoulseekImportResult;
    try {
      result = await importService.importAlbumTransfer({
        resourceRef: row.resource_ref,
        albumIdentityId: row.album_identity_id,
        completedPath,
        policy,
        binding,
        transferId: id,
        qualityPolicy: stored.qualityPolicy!,
      });
    } catch (error) {
      await this.#set(id, {
        state: "needs_review",
        error: `Music import requires review: ${(error as Error).message}`,
      });
      return { state: "needs_review" };
    }
    if (result.status === "needs_review") {
      await this.#set(id, {
        state: "needs_review",
        error: result.reason ?? "Music import requires review",
      });
      return { state: "needs_review", import: result };
    }
    if (result.status === "imported" || result.status === "partial") {
      await this.#set(id, { state: "imported", error: null });
      await this.#peers.record(candidate.username, "success");
      return { state: "imported", import: result };
    }
    await this.#set(id, { state: "failed", error: result.reason ?? "import failed" });
    await this.#peers.record(candidate.username, "failure");
    return { state: "failed", import: result };
  }

  async #set(
    id: string,
    patch: Partial<{ state: string; completed_path: string; error: string | null }>
  ): Promise<void> {
    await this.db
      .updateTable("soulseek_transfers")
      .set({ ...patch, updated_at: nowIso() })
      .where("id", "=", id)
      .execute();
  }
}
