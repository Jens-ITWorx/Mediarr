import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import path from "node:path";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { EventLog, type DomainEvent } from "@mediarr/jobs";
import { redactSensitiveText } from "@mediarr/networking";
import {
  assertMusicImportBinding,
  fulfillMusicImport,
  MusicFulfillmentConflict,
  readMusicImportIntent,
  readMusicImportJournal,
  type MusicFulfillmentPayload,
} from "@mediarr/soulseek";
import type { ImportPlan, TargetReceipt } from "@mediarr/storage";
import type { Runtime } from "./runtime.js";

type RecoveryRuntime = Pick<Runtime, "authorizeDatabaseMutation" | "events">;
const conflict = () =>
  new MusicFulfillmentConflict("Music recovery evidence changed; refresh and review again");
export const publicLabel = (value: string, limit: number) =>
  redactSensitiveText(
    value
      .replace(/\b(?:https?|magnet):[^\s]+/gi, "[withheld URL]")
      .replace(/\b(api[_-]?key|token|password|secret)=([^\s&]+)/gi, "$1=[withheld]")
  )
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .trim()
    .slice(0, limit) || null;
export const publicFileName = (value: string) =>
  publicLabel(
    path.basename(value).replaceAll("\\", "/").split("/").at(-1)!.replaceAll(":", "-"),
    1024
  ) ?? "Recorded file";
const byteLength = (db: Db, column: string) =>
  isPostgresDb(db)
    ? sql<number>`octet_length(${sql.ref(column)})`
    : sql<number>`length(cast(${sql.ref(column)} as blob))`;

async function readTransfer(db: Db, transferId: string) {
  const transfer = await db
    .selectFrom("soulseek_transfers")
    .select(["id", "album_identity_id", "state"])
    .where("id", "=", transferId)
    .executeTakeFirst();
  if (!transfer) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_transfer_not_found_bb974385fa"), 404);
  return transfer;
}

/** Shared immutable transfer binding; action-specific journal eligibility is checked by each caller. */
export async function readMusicImportReviewContext(db: Db, root: string, transferId: string, planId: string) {
  const transfer = await db
    .selectFrom("soulseek_transfers")
    .select(["id", "album_identity_id", "resource_ref", "candidate", "state", "completed_path"])
    .where("id", "=", transferId)
    .where(byteLength(db, "candidate"), "<=", 8_000_000)
    .executeTakeFirst();
  if (!transfer || !transfer.completed_path) throw conflict();
  const intent = await readMusicImportIntent(db, planId, transferId);
  const payload = JSON.parse(intent.payload) as MusicFulfillmentPayload;
  const envelope = JSON.parse(transfer.candidate) as {
    version: number;
    binding: unknown;
    candidate?: unknown;
    destination: string;
    batchId: string;
    policy?: { requireLossless?: unknown; allowUpgrade?: unknown };
    qualityPolicy?: unknown;
  };
  if (
    envelope.version !== 2 ||
    typeof envelope.batchId !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(envelope.batchId) ||
    !envelope.candidate ||
    typeof envelope.policy?.requireLossless !== "boolean" ||
    envelope.policy.allowUpgrade !== false ||
    envelope.destination !== transfer.completed_path ||
    JSON.stringify(envelope.binding) !== JSON.stringify(payload.binding) ||
    payload.version !== 1 ||
    payload.binding.albumIdentityId !== transfer.album_identity_id ||
    payload.binding.editionId !== intent.edition_id ||
    payload.fulfillment.trackId !== intent.track_id ||
    path.resolve(payload.libraryRoot) !== path.resolve(root)
  )
    throw conflict();
  await assertMusicImportBinding(db, payload.binding);
  const track = payload.binding.tracks.find((entry) => entry.id === intent.track_id);
  if (!track || typeof payload.fulfillment.file !== "string" || !payload.fulfillment.file ||
      typeof payload.source !== "string") throw conflict();
  const { journal, steps } = await readMusicImportJournal(db, planId);
  const plan = JSON.parse(journal.plan) as ImportPlan;
  const file = Array.isArray(plan.files) && plan.files.length === 1 ? plan.files[0] : undefined;
  if (!file || file.sourcePath !== payload.source || file.targetPath !== payload.fulfillment.file)
    throw conflict();
  return { intent, payload, track, journal, steps, plan, file, transfer, envelope };
}

/** Database-only review. Physical identity, containment and full bytes are checked during recovery. */
async function readReview(db: Db, root: string, transferId: string, planId: string,
  recorded?: Awaited<ReturnType<typeof readMusicImportReviewContext>>) {
  const { intent, payload, track, journal, steps, plan, file, transfer } =
    recorded ?? await readMusicImportReviewContext(db, root, transferId, planId);
  const placements = steps.filter(
    (step) =>
      ["hardlink", "reflink", "place"].includes(step.kind) &&
      step.target_path === payload.fulfillment.file
  );
  const receipt =
    placements.length === 1
      ? (JSON.parse(placements[0]!.expected) as { targetReceipt?: TargetReceipt }).targetReceipt
      : null;
  if (
    !plan.captureTargetIdentity ||
    plan.files.length !== 1 ||
    !file ||
    file.sourcePath !== payload.source ||
    file.targetPath !== payload.fulfillment.file ||
    !receipt ||
    receipt.type !== "file" ||
    !/^[a-f0-9]{64}$/.test(receipt.sha256) ||
    receipt.sha256 !== file.sourceContentSha256
  )
    throw conflict();
  const mapping = await db
    .selectFrom("track_file_mappings")
    .selectAll()
    .where("track_id", "=", intent.track_id)
    .limit(2)
    .execute();
  const assets = await db
    .selectFrom("file_assets")
    .select("id")
    .where("path", "=", file.targetPath)
    .limit(2)
    .execute();
  const owners = await db
    .selectFrom("ownership_claims")
    .select("id")
    .where("path", "=", file.targetPath)
    .where("owner_kind", "=", "library")
    .where("active", "=", 1)
    .limit(2)
    .execute();
  const eligible =
    transfer.state === "needs_review" &&
    intent.status === "pending" &&
    journal.status === "completed" &&
    steps.length > 0 &&
    steps.every((step) => step.state === "done") &&
    mapping.length === 0 &&
    assets.length === 0 &&
    owners.length === 0;
  return {
    intent,
    payload,
    track,
    journal,
    transfer,
    eligible,
    revision: createHash("sha256")
      .update(
        JSON.stringify({
          root: path.resolve(root),
          transfer,
          intent,
          journal,
          steps,
          mapping,
          assets,
          owners,
        })
      )
      .digest("hex"),
  };
}

export async function musicRecoveryAccess(db: Db, runtime: RecoveryRuntime, actorUserId: string) {
  const actor = await db
    .selectFrom("users")
    .select(["role", "disabled_at"])
    .where("id", "=", actorUserId)
    .executeTakeFirst();
  if (!actor || actor.role !== "admin" || actor.disabled_at)
    return { allowed: false, reason: "Administrator access is required" };
  const capability = await runtime.authorizeDatabaseMutation(db, "music.import.fulfill");
  return {
    allowed: !!capability,
    reason: capability ? null : "Metadata recovery is disabled in the current runtime mode",
  };
}

export async function readMusicRecoveryPage(
  db: Db,
  root: string,
  transferId: string,
  page: { offset: number; limit: number }
) {
  const transfer = await readTransfer(db, transferId);
  const count = await db
    .selectFrom("music_import_fulfillments")
    .select(({ fn }) => fn.countAll<string>().as("count"))
    .where("transfer_id", "=", transferId)
    .executeTakeFirstOrThrow();
  const rows = await db
    .selectFrom("music_import_fulfillments")
    .select(["plan_id", "status", "created_at", "completed_at"])
    .where("transfer_id", "=", transferId)
    .orderBy("created_at", "desc")
    .orderBy("plan_id")
    .offset(page.offset)
    .limit(page.limit)
    .execute();
  const plans = [];
  for (const row of rows) {
    let review: Awaited<ReturnType<typeof readReview>> | null = null;
    let recorded: Awaited<ReturnType<typeof readMusicImportReviewContext>> | null = null;
    try {
      recorded = await readMusicImportReviewContext(db, root, transferId, row.plan_id);
      review = await readReview(db, root, transferId, row.plan_id, recorded);
    } catch {
      /* Malformed or legacy evidence remains inspectable but not actionable. */
    }
    plans.push({
      planId: row.plan_id,
      status: row.status,
      createdAt: row.created_at,
      completedAt: row.completed_at,
      revision: review?.eligible ? review.revision : null,
      journalStatus: recorded?.journal.status ?? "unavailable",
      trackTitle: recorded ? publicLabel(recorded.track.title, 4096) : null,
      discNumber: recorded?.track.discNumber ?? null,
      trackNumber: recorded?.track.trackNumber ?? null,
      fileName: recorded ? publicFileName(recorded.payload.fulfillment.file) : null,
      recoverable: review?.eligible ?? false,
      blockedReason: review?.eligible
        ? null
        : row.status === "completed"
          ? "Metadata already completed"
          : "Journal, transfer or edition evidence requires review; no automatic recovery is available",
    });
  }
  const total = Number(count.count);
  return {
    transferId,
    albumId: transfer.album_identity_id,
    state: transfer.state,
    plans,
    page: { ...page, total, hasMore: page.offset + rows.length < total },
  };
}

/** One already-placed file only. Never releases the whole transfer or resumes physical operations. */
export async function recoverMusicImport(
  db: Db,
  runtime: RecoveryRuntime,
  root: string,
  input: {
    transferId: string;
    planId: string;
    expectedRevision: string;
    actorUserId: string;
    correlationId: string;
  }
) {
  const authorizeMutate = async (transaction = db) => {
    const actor = await transaction
      .selectFrom("users")
      .select(["role", "disabled_at"])
      .where("id", "=", input.actorUserId)
      .executeTakeFirst();
    if (!actor || actor.role !== "admin" || actor.disabled_at)
      throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
    return runtime.authorizeDatabaseMutation(transaction, "music.import.fulfill");
  };
  if (!(await authorizeMutate()))
    throw new AppError(ErrorCode.EFFECT_DENIED, applicationMessage("apiMessage.metadata_recovery_is_disabled_01c9998209"), 503);
  await readTransfer(db, input.transferId);
  let reviewed: Awaited<ReturnType<typeof readReview>>;
  try {
    reviewed = await readReview(db, root, input.transferId, input.planId);
  } catch {
    throw conflict();
  }
  if (!reviewed.eligible || reviewed.revision !== input.expectedRevision) throw conflict();
  let event: DomainEvent | undefined;
  let result:
    | {
        transferId: string;
        planId: string;
        status: "completed";
        trackId: string;
        fileAssetId: string;
        fileName: string;
        remainingPending: number;
        transferState: string;
      }
    | undefined;
  await fulfillMusicImport(
    db,
    input.planId,
    input.transferId,
    reviewed.transfer.album_identity_id,
    root,
    { authorizeMutate },
    reviewed.payload.binding,
    {
      admit: async (trx) => {
        await trx
          .updateTable("soulseek_transfers")
          .set({ state: sql.ref("state") })
          .where("id", "=", input.transferId)
          .execute();
        await trx
          .updateTable("import_plans")
          .set({ status: sql.ref("status") })
          .where("id", "=", input.planId)
          .execute();
        await trx
          .updateTable("file_operations")
          .set({ state: sql.ref("state") })
          .where("plan_id", "=", input.planId)
          .execute();
        let current: Awaited<ReturnType<typeof readReview>>;
        try {
          current = await readReview(trx, root, input.transferId, input.planId);
        } catch {
          throw conflict();
        }
        if (!current.eligible || current.revision !== input.expectedRevision) throw conflict();
      },
      completed: async (trx, fileAssetId) => {
        event = await new EventLog(trx).append("music.import.recovered", {
          resourceRef: `album:${reviewed.transfer.album_identity_id}`,
          correlationId: input.correlationId,
          payload: {
            transferId: input.transferId,
            planId: input.planId,
            trackId: reviewed.intent.track_id,
            fileAssetId,
            actorUserId: input.actorUserId,
            reviewedRevision: input.expectedRevision,
          },
        });
        const pending = await trx
          .selectFrom("music_import_fulfillments")
          .select(({ fn }) => fn.countAll<string>().as("count"))
          .where("transfer_id", "=", input.transferId)
          .where("status", "=", "pending")
          .executeTakeFirstOrThrow();
        result = {
          transferId: input.transferId,
          planId: input.planId,
          status: "completed",
          trackId: reviewed.intent.track_id,
          fileAssetId,
          fileName: publicFileName(reviewed.payload.fulfillment.file),
          remainingPending: Number(pending.count),
          transferState: "needs_review",
        };
      },
    }
  );
  if (!result || !event) throw conflict();
  try {
    await runtime.events.publishCommitted(event);
  } catch {
    /* Durable audit survives notification failure. */
  }
  return result;
}
