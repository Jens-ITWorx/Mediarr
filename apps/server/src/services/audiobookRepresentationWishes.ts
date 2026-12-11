import {
  successMessage,
  successReason,
  type SuccessMessageKey,
} from "@mediarr/contracts/success-messages";
import type { ApiMessageDescriptor, LocalizedApplicationMessage } from "@mediarr/contracts/core";
import {
  audiobookCutoffReasonMessage,
  audiobookNoUpgradeMessage,
} from "./audiobookPresentation.js";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { randomUUID } from "node:crypto";
import {
  AppError,
  AudioRenditionTargetSchema,
  ErrorCode,
  audioCodecQualityTier,
  type AudioRenditionTarget,
} from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import {
  audiobookAlternateAdmissibility,
  audiobookContainerCodec,
  audiobookRepresentationLabel,
  audiobookWishAcquisitionState,
  audiobookWishDigest,
  evaluateAudiobookCutoff,
  listAudiobookRepresentationWishes,
  lockAudiobookImportParents,
  readOpenAudiobookRepresentationWish,
  type AudiobookAlternateAdmissibility,
  type AudiobookCutoffEvaluation,
  type AudiobookRepresentationWish,
  type AudiobookWishAcquisitionState,
  AudiobookRepresentationWishError,
} from "@mediarr/audiobooks";
import {
  lstatSourceIdentity,
  mediaIntegritySourceSnapshot,
  statIdentity,
  type MediaIntegritySourceSnapshot,
} from "@mediarr/storage";
import { captureAudiobookSearchTarget } from "./audiobookSearchTarget.js";
import type { CommandService } from "./commands.js";

/**
 * Ledger #286 — audiobook representation search and automatic upgrade detection (server side).
 *
 * - Cutoff: the edition's effective Audio policy (profile or desired assignment target) against
 *   the measured stream family of each filled representation (`evaluateAudiobookCutoff`).
 * - Wishes: ONE wanted extra representation per edition. An operator asks for an alternative
 *   (its own exact rendition goal); detection records an upgrade (the profile target) when every
 *   current copy is below the cutoff. Either is acquired by the normal Audio acquisition path and
 *   imported beside the current copy, which is never touched.
 * - Retirement: a superseded copy is only ever recycled by a reviewed, revision-bound retirement
 *   through the deletion journal (`CommandService.retireAudiobookRepresentation`).
 */
export type WishAuthorize = (transaction: Db) => Promise<void>;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const SYSTEM_DETECTION = "system:upgrade-detection";

const conflict = (message: ConstructorParameters<typeof AppError>[1]) =>
  new AppError(ErrorCode.CONFLICT, message, 409);
const notFound = () =>
  new AppError(
    ErrorCode.NOT_FOUND,
    applicationMessage("apiMessage.audiobook_edition_not_found_7149cb1ca3"),
    404
  );

async function snapshot<T>(db: Db, read: (trx: Db) => Promise<T>): Promise<T> {
  if (db.isTransaction) {
    if (!(await hasConsistentReadIsolation(db)))
      throw conflict(applicationMessage("apiMessage.a_consistent_read_is_required_2202bdebb9"));
    return read(db);
  }
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(read);
}

async function representationRows(db: Db, editionId: string) {
  return db
    .selectFrom("audiobook_representations")
    .select([
      "id",
      "kind",
      "container",
      "quality",
      "source",
      "status",
      "is_default",
      "part_count",
      "total_duration_seconds",
      "created_at",
    ])
    .where("edition_identity_id", "=", editionId)
    .orderBy("created_at")
    .orderBy("id")
    .limit(257)
    .execute();
}

/** A write transaction whose reads are one consistent snapshot (REPEATABLE READ on PostgreSQL). */
export function snapshotTransaction<T>(db: Db, work: (trx: Db) => Promise<T>): Promise<T> {
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(work);
}

/**
 * The effective policy target and upgrade switch the edition is acquired against right now. The
 * policy loader requires a consistent read snapshot; a caller in a READ COMMITTED transaction, or
 * any policy failure, yields an explicit `unavailable` reason — never a silent "unknown".
 */
async function effectivePolicy(db: Db, editionId: string) {
  if (db.isTransaction && !(await hasConsistentReadIsolation(db)))
    return {
      unavailable:
        "The Audio policy needs a consistent read snapshot; the cutoff was not evaluated here.",
      unavailableMessage: successMessage("successMessage.cutoff.snapshotUnavailable")
        .displayMessage,
    } as const;
  try {
    const captured = await captureAudiobookSearchTarget(
      db,
      `audiobook-edition:${editionId}`,
      async () => undefined
    );
    return {
      target: captured.policy.audioPolicy?.target ?? null,
      container: captured.policy.audioPolicy?.container,
      upgradesAllowed: captured.policy.upgradesAllowed !== false,
    } as const;
  } catch (error) {
    return {
      unavailable: `The Audio policy could not be read: ${error instanceof Error ? error.message : "unknown error"}`,
      unavailableMessage:
        error instanceof AppError && error.displayMessage
          ? error.displayMessage
          : error instanceof Error
            ? successMessage("successMessage.cutoff.policyUnreadable", { apiValue0: error.message })
                .displayMessage
            : successMessage("successMessage.cutoff.policyUnknownError").displayMessage,
    } as const;
  }
}

async function evaluateEditionCutoffView(
  db: Db,
  editionId: string
): Promise<{ evaluation: AudiobookCutoffEvaluation; reasonMessage?: ApiMessageDescriptor }> {
  const policy = await effectivePolicy(db, editionId);
  const reps = await representationRows(db, editionId);
  if ("unavailable" in policy) {
    const evaluation = evaluateAudiobookCutoff({
      target: null,
      upgradesAllowed: false,
      unavailable: policy.unavailable,
      representations: reps.map((rep) => ({
        id: rep.id,
        status: rep.status,
        container: rep.container,
        isDefault: rep.is_default === 1,
      })),
    });
    return {
      evaluation,
      ...(policy.unavailableMessage ? { reasonMessage: policy.unavailableMessage } : {}),
    };
  }
  const parts =
    policy.container === "m4b" && reps.length
      ? await db
          .selectFrom("audiobook_parts as p")
          .leftJoin("file_assets as f", "f.id", "p.file_asset_id")
          .select(["p.representation_id", "p.status", "f.path", "f.missing_since"])
          .where(
            "p.representation_id",
            "in",
            reps.map((rep) => rep.id)
          )
          .limit(4097)
          .execute()
      : [];
  const singleM4b = new Map<string, boolean | null>();
  if (policy.container === "m4b")
    for (const rep of reps) {
      const members = parts.filter((part) => part.representation_id === rep.id);
      singleM4b.set(
        rep.id,
        parts.length > 4096
          ? null
          : rep.kind !== "single-file" || rep.part_count !== 1
            ? false
            : members.length !== 1 ||
                !members[0]!.path ||
                members[0]!.status !== "present" ||
                members[0]!.missing_since !== null
              ? null
              : /\.m4b$/i.test(members[0]!.path)
      );
    }
  const evaluation = evaluateAudiobookCutoff({
    target: policy.target,
    ...(policy.container ? { container: policy.container } : {}),
    upgradesAllowed: policy.upgradesAllowed,
    representations: reps.map((rep) => ({
      id: rep.id,
      status: rep.status,
      container: rep.container,
      isDefault: rep.is_default === 1,
      ...(policy.container ? { singleM4b: singleM4b.get(rep.id) ?? null } : {}),
    })),
  });
  const reasonMessage = audiobookCutoffReasonMessage(evaluation);
  return { evaluation, ...(reasonMessage ? { reasonMessage } : {}) };
}

export async function evaluateEditionCutoff(
  db: Db,
  editionId: string
): Promise<AudiobookCutoffEvaluation> {
  return (await evaluateEditionCutoffView(db, editionId)).evaluation;
}

/**
 * Close what the evidence already settled: a wish whose acquisition completed is `filled` (with the
 * exact target it was acquired against); an open upgrade that is not being acquired is `cancelled`
 * when its cutoff became met again, or when the profile target changed since it was recorded (its
 * label would name the wrong rendition; detection records a fresh one). An `unknown` or
 * `unavailable` evaluation never closes anything.
 */
export async function settleAudiobookRepresentationWishes(db: Db, editionId: string) {
  let wish: AudiobookRepresentationWish | null, state: AudiobookWishAcquisitionState;
  try {
    wish = await readOpenAudiobookRepresentationWish(db, editionId);
    if (!wish) return null;
    state = await audiobookWishAcquisitionState(db, wish);
  } catch (error) {
    // corrupt wish evidence is left for review; it never fails the caller's transaction
    if (error instanceof AudiobookRepresentationWishError) return null;
    throw error;
  }
  if (state.representationId) {
    await db
      .updateTable("audiobook_representation_wishes")
      .set({
        status: "filled",
        representation_id: state.representationId,
        ...(state.acquiredTarget ? { audio_target: JSON.stringify(state.acquiredTarget) } : {}),
        updated_at: nowIso(),
      })
      .where("id", "=", wish.id)
      .where("status", "=", "wanted")
      .execute();
    return { ...wish, status: "filled" as const, representationId: state.representationId };
  }
  if (wish.purpose === "upgrade" && !state.acquiring) {
    const cutoff = await evaluateEditionCutoff(db, editionId);
    const settled = ["met", "upgrades_disabled", "not_applicable"].includes(cutoff.state);
    const drifted =
      cutoff.state === "unmet" &&
      cutoff.target !== null &&
      audiobookRepresentationLabel(cutoff.target) !== wish.label;
    if (settled || drifted) {
      await db
        .updateTable("audiobook_representation_wishes")
        .set({
          status: "cancelled",
          reason: settled
            ? `Cutoff no longer unmet: ${cutoff.reason}`
            : "The quality profile target changed since this upgrade was recorded.",
          updated_at: nowIso(),
        })
        .where("id", "=", wish.id)
        .where("status", "=", "wanted")
        .execute();
      return { ...wish, status: "cancelled" as const };
    }
  }
  return wish;
}

function sameRendition(target: AudioRenditionTarget, container: string | null) {
  const codec = audiobookContainerCodec(container);
  const tier = audioCodecQualityTier(codec);
  return tier === target.tier && (!target.codec || codec === target.codec);
}

/** Create the edition's one wanted wish. Mutation authority is re-checked under the parent locks. */
export async function createAudiobookRepresentationWish(
  db: Db,
  input: {
    editionId: string;
    purpose: "alternative" | "upgrade";
    audioTarget?: unknown;
    createdBy: string | null;
    authorize: WishAuthorize;
  }
): Promise<AudiobookRepresentationWish> {
  if (!UUID.test(input.editionId)) throw notFound();
  let target: AudioRenditionTarget | null = null;
  if (input.purpose === "alternative") {
    const parsed = AudioRenditionTargetSchema.safeParse(input.audioTarget);
    if (!parsed.success)
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.choose_the_exact_audio_rendition_51b65c2a73"),
        400
      );
    target = parsed.data;
  } else if (input.audioTarget !== undefined)
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.an_upgrade_follows_the_quality_6c3627101d"),
      400
    );
  return snapshotTransaction(db, async (trx) => {
    await input.authorize(trx);
    try {
      await lockAudiobookImportParents(trx, input.editionId);
    } catch {
      throw notFound();
    }
    const settled = await settleAudiobookRepresentationWishes(trx, input.editionId);
    if (settled?.status === "wanted")
      throw conflict(applicationMessage("apiMessage.this_edition_already_has_a_9de195a398"));
    const reps = await representationRows(trx, input.editionId);
    const live = reps.filter((rep) => rep.status !== "retired");
    const filled = live.filter((rep) => rep.status === "filled");
    if (!filled.length)
      throw conflict(applicationMessage("apiMessage.the_edition_has_no_complete_8fd4047a59"));
    if (filled.length !== live.length)
      throw conflict(
        applicationMessage("apiMessage.an_incomplete_representation_of_this_6595fe57e5")
      );
    const pending = await trx
      .selectFrom("audiobook_import_fulfillments")
      .select("plan_id")
      .where("edition_identity_id", "=", input.editionId)
      .where("status", "=", "pending")
      .executeTakeFirst();
    if (pending)
      throw conflict(applicationMessage("apiMessage.an_audiobook_import_for_this_c579cbdcd2"));
    if (input.purpose === "upgrade") {
      const cutoffView = await evaluateEditionCutoffView(trx, input.editionId);
      const cutoff = cutoffView.evaluation;
      if (cutoff.state !== "unmet")
        throw conflict(audiobookNoUpgradeMessage(cutoff.reason, cutoffView.reasonMessage));
      if (!cutoff.target)
        throw conflict(applicationMessage("apiMessage.the_audio_quality_policy_target_100d2da628"));
      // the upgrade follows the profile target at acquisition time (audio_target stays null)
      return insert(
        trx,
        input,
        null,
        audiobookRepresentationLabel(cutoff.target),
        cutoff.currentRepresentationId,
        cutoff.reason
      );
    }
    const goal = target!;
    if (filled.some((rep) => sameRendition(goal, rep.container)))
      throw conflict(applicationMessage("apiMessage.a_current_copy_already_has_c72cb1e3f7"));
    const label = audiobookRepresentationLabel(goal);
    return insert(trx, input, goal, label, null, `Alternative ${label} copy requested.`);
  });
}

async function insert(
  trx: Db,
  input: {
    editionId: string;
    purpose: "alternative" | "upgrade";
    createdBy: string | null;
    authorize: WishAuthorize;
  },
  target: AudioRenditionTarget | null,
  label: string,
  source: string | null,
  reason: string
): Promise<AudiobookRepresentationWish> {
  const now = nowIso();
  const id = randomUUID();
  await trx
    .insertInto("audiobook_representation_wishes")
    .values({
      id,
      edition_identity_id: input.editionId,
      purpose: input.purpose,
      audio_target: target ? JSON.stringify(target) : null,
      label,
      source_representation_id: source,
      status: "wanted",
      representation_id: null,
      reason,
      created_by: input.createdBy,
      created_at: now,
      updated_at: now,
    })
    .execute();
  await input.authorize(trx);
  const wish = await readOpenAudiobookRepresentationWish(trx, input.editionId);
  if (!wish || wish.id !== id)
    throw conflict(applicationMessage("apiMessage.the_wish_changed_while_it_d9c2eb0557"));
  return wish;
}

export async function cancelAudiobookRepresentationWish(
  db: Db,
  input: { editionId: string; wishId: string; authorize: WishAuthorize; reason?: string }
): Promise<void> {
  if (!UUID.test(input.editionId) || !UUID.test(input.wishId)) throw notFound();
  await snapshotTransaction(db, async (trx) => {
    await input.authorize(trx);
    try {
      await lockAudiobookImportParents(trx, input.editionId);
    } catch {
      throw notFound();
    }
    const wish = await readOpenAudiobookRepresentationWish(trx, input.editionId);
    if (!wish || wish.id !== input.wishId)
      throw conflict(applicationMessage("apiMessage.this_wish_is_no_longer_1d24ab7588"));
    const state = await audiobookWishAcquisitionState(trx, wish);
    if (state.acquiring || state.representationId)
      throw conflict(applicationMessage("apiMessage.this_wish_is_being_acquired_404e12f2d2"));
    const active = await trx
      .selectFrom("grabs")
      .select("id")
      .where("resource_ref", "=", `audiobook-edition:${input.editionId}`)
      .where("status", "in", [
        "pending",
        "dispatching",
        "dispatch_unknown",
        "reconciliation_required",
        "sent",
        "downloading",
        "completed",
      ])
      .executeTakeFirst();
    if (active)
      throw conflict(applicationMessage("apiMessage.a_download_for_this_edition_5e20c932ef"));
    await trx
      .updateTable("audiobook_representation_wishes")
      .set({
        status: "cancelled",
        reason: input.reason ?? "Cancelled by an administrator",
        updated_at: nowIso(),
      })
      .where("id", "=", wish.id)
      .where("status", "=", "wanted")
      .execute();
    await input.authorize(trx);
  });
}

/**
 * Automatic upgrade detection: one bounded pass over monitored editions with a complete copy. An
 * edition whose every copy is below the cutoff, with no wish and no import in flight, gets an
 * upgrade wish (feeding Wanted cutoff-unmet and audio cutoff Hunts). Unknown evidence never
 * becomes an upgrade.
 */
export async function detectAudiobookUpgrades(
  db: Db,
  options: { authorize: WishAuthorize; afterEditionId?: string | null; limit?: number }
): Promise<{ scanned: number; created: string[]; nextCursor: string | null }> {
  const limit = Math.max(1, Math.min(200, options.limit ?? 100));
  let query = db
    .selectFrom("audiobook_editions as e")
    .innerJoin("works as w", "w.identity_id", "e.work_identity_id")
    .innerJoin("authors as a", "a.identity_id", "w.author_identity_id")
    .select("e.identity_id as id")
    .where("e.monitored", "=", 1)
    .where("w.monitored", "=", 1)
    .where("a.monitored", "=", 1)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("audiobook_representations as r")
          .select("r.id")
          .whereRef("r.edition_identity_id", "=", "e.identity_id")
          .where("r.status", "=", "filled")
      )
    )
    .orderBy("e.identity_id")
    .limit(limit);
  if (options.afterEditionId && UUID.test(options.afterEditionId))
    query = query.where("e.identity_id", ">", options.afterEditionId);
  const rows = await query.execute();
  const created: string[] = [];
  for (const row of rows) {
    // an open upgrade whose cutoff became met again, or whose target drifted, closes first
    const open = await readOpenAudiobookRepresentationWish(db, row.id).catch(() => null);
    if (open?.purpose === "upgrade")
      await snapshotTransaction(db, async (trx) => {
        await options.authorize(trx);
        await settleAudiobookRepresentationWishes(trx, row.id);
      });
    const cutoff = await evaluateEditionCutoff(db, row.id);
    if (cutoff.state !== "unmet") continue;
    try {
      const wish = await createAudiobookRepresentationWish(db, {
        editionId: row.id,
        purpose: "upgrade",
        createdBy: SYSTEM_DETECTION,
        authorize: options.authorize,
      });
      created.push(wish.id);
    } catch (error) {
      // an existing wish, an incomplete copy or an import in flight stays as it is
      if (error instanceof AppError && error.statusCode === 409) continue;
      throw error;
    }
  }
  return {
    scanned: rows.length,
    created,
    nextCursor: rows.length === limit ? rows[rows.length - 1]!.id : null,
  };
}

/** One edition, on demand (the cutoff Hunt's `searchOne`): ensure the wanted upgrade exists. */
export async function ensureAudiobookUpgradeWish(
  db: Db,
  editionId: string,
  authorize: WishAuthorize
): Promise<boolean> {
  const open = await readOpenAudiobookRepresentationWish(db, editionId).catch(() => null);
  if (open?.purpose === "upgrade") {
    const settled = await snapshotTransaction(db, async (trx) => {
      await authorize(trx);
      return settleAudiobookRepresentationWishes(trx, editionId);
    });
    if (settled?.status === "wanted") return true;
  } else if (open) return true;
  if ((await evaluateEditionCutoff(db, editionId)).state !== "unmet") return false;
  try {
    await createAudiobookRepresentationWish(db, {
      editionId,
      purpose: "upgrade",
      createdBy: SYSTEM_DETECTION,
      authorize,
    });
    return true;
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 409) return false;
    throw error;
  }
}

// ---- reviewed retirement of a superseded copy ---------------------------------------------------

interface RetirementFile {
  id: string;
  path: string;
  sizeBytes: number;
  live: {
    deviceId: string;
    inode: string;
    sizeBytes: number;
    mtime: string;
    linkCount: number;
  } | null;
}
export interface AudiobookRetirementReview {
  representationId: string;
  offered: boolean;
  reason: string;
  reasonMessage?: ApiMessageDescriptor;
  /** the filled copy that keeps the edition satisfied (upgrade target first, then the newest) */
  replacementRepresentationId: string | null;
  superseded: boolean;
  fileCount: number;
  totalBytes: number;
  revision: string;
}

async function retirementFacts(
  db: Db,
  commands: CommandService,
  editionId: string,
  representationId: string
) {
  const reps = await representationRows(db, editionId);
  const rep = reps.find((row) => row.id === representationId);
  if (!rep) return null;
  const others = reps.filter((row) => row.id !== representationId && row.status === "filled");
  const wishes = await listAudiobookRepresentationWishes(db, editionId, 50).catch(() => []);
  const upgrade = wishes.find(
    (wish) =>
      wish.purpose === "upgrade" &&
      wish.status === "filled" &&
      wish.sourceRepresentationId === representationId &&
      wish.representationId !== null &&
      others.some((row) => row.id === wish.representationId)
  );
  const replacement =
    upgrade?.representationId ??
    [...others].sort((a, b) => b.created_at.localeCompare(a.created_at))[0]?.id ??
    null;
  const { files } = await commands.audiobookRepresentationFiles(editionId, representationId, db);
  const sizes = files.length
    ? await db
        .selectFrom("file_assets")
        .select(["id", "size_bytes"])
        .where(
          "id",
          "in",
          files.map((file) => file.id)
        )
        .execute()
    : [];
  const facts: RetirementFile[] = [];
  for (const file of files) {
    const object = await lstatSourceIdentity(file.path).catch(() => null);
    const stat = object?.type === "file" ? await statIdentity(file.path).catch(() => null) : null;
    facts.push({
      id: file.id,
      path: file.path,
      sizeBytes: Number(sizes.find((row) => row.id === file.id)?.size_bytes ?? 0),
      live: stat
        ? {
            deviceId: stat.deviceId,
            inode: stat.inode,
            sizeBytes: stat.sizeBytes,
            mtime: stat.mtime,
            linkCount: stat.linkCount,
          }
        : null,
    });
  }
  const blockerView = await commands.audiobookRetirementBlockerView(editionId, db);
  const blocker = blockerView?.message ?? null;
  const revision = audiobookWishDigest({
    editionId,
    representationId,
    status: rep.status,
    replacement,
    others: others.map((row) => row.id),
    files: facts.map((file) => [file.id, file.path, file.sizeBytes, file.live]),
  });
  return { rep, replacement, superseded: Boolean(upgrade), facts, blocker, blockerView, revision };
}

export async function reviewAudiobookRepresentationRetirement(
  db: Db,
  commands: CommandService,
  editionId: string,
  representationId: string
): Promise<AudiobookRetirementReview> {
  if (!UUID.test(editionId) || !UUID.test(representationId)) throw notFound();
  const facts = await retirementFacts(db, commands, editionId, representationId);
  if (!facts)
    throw new AppError(
      ErrorCode.NOT_FOUND,
      applicationMessage("apiMessage.representation_not_found_for_this_dcf351ef49"),
      404
    );
  const base = {
    representationId,
    replacementRepresentationId: facts.replacement,
    superseded: facts.superseded,
    fileCount: facts.facts.length,
    totalBytes: facts.facts.reduce((sum, file) => sum + file.sizeBytes, 0),
    revision: facts.revision,
  };
  const refuse = (value: string | LocalizedApplicationMessage) => ({
    ...base,
    offered: false,
    reason: typeof value === "string" ? value : value.message,
    ...(typeof value !== "string" && value.displayMessage
      ? { reasonMessage: value.displayMessage }
      : {}),
  });
  if (facts.rep.status !== "filled")
    return refuse(successMessage("successMessage.retirement.incomplete"));
  if (!facts.replacement) return refuse(successMessage("successMessage.retirement.onlyCopy"));
  if (facts.blocker) return refuse(facts.blockerView ?? facts.blocker);
  if (!facts.facts.length) return refuse(successMessage("successMessage.retirement.noFiles"));
  if (facts.facts.some((file) => file.live === null || file.live.sizeBytes !== file.sizeBytes))
    return refuse(successMessage("successMessage.retirement.fileChanged"));
  const reps = await representationRows(db, editionId);
  const replacement = reps.find((row) => row.id === facts.replacement);
  const a = facts.rep.total_duration_seconds,
    b = replacement?.total_duration_seconds ?? null;
  const chapterRefreshNeeded =
    facts.rep.is_default === 1 &&
    a !== null &&
    b !== null &&
    Math.abs(a - b) > Math.max(2, a * 0.01);
  const reasonKey: SuccessMessageKey = facts.superseded
    ? chapterRefreshNeeded
      ? "successMessage.retirement.upgradedRefresh"
      : "successMessage.retirement.upgraded"
    : chapterRefreshNeeded
      ? "successMessage.retirement.otherCopyRefresh"
      : "successMessage.retirement.otherCopy";
  return { ...base, offered: true, ...successReason(reasonKey) };
}

export async function retireAudiobookRepresentationReviewed(
  db: Db,
  commands: CommandService,
  input: {
    editionId: string;
    representationId: string;
    expectedRevision: string;
    createdBy: string | null;
    authorize: WishAuthorize;
  },
  correlationId: string
) {
  const review = await reviewAudiobookRepresentationRetirement(
    db,
    commands,
    input.editionId,
    input.representationId
  );
  if (review.revision !== input.expectedRevision)
    return {
      status: "reconciliation_required" as const,
      filesRecycled: 0,
      reason:
        "The copy, its files or its replacement changed since review. Mediarr left every file unchanged; review it again.",
    };
  if (!review.offered || !review.replacementRepresentationId)
    return {
      status: "reconciliation_required" as const,
      filesRecycled: 0,
      reason: review.reason,
      ...(review.reasonMessage ? { reasonMessage: review.reasonMessage } : {}),
    };
  const facts = await retirementFacts(db, commands, input.editionId, input.representationId);
  if (!facts || facts.revision !== review.revision)
    return {
      status: "reconciliation_required" as const,
      filesRecycled: 0,
      ...successReason("successMessage.retirement.reviewChanged"),
    };
  const expectedContent: Record<string, MediaIntegritySourceSnapshot> = {};
  for (const file of facts.facts) {
    const snap = await mediaIntegritySourceSnapshot(file.path).catch(() => null);
    if (
      !snap ||
      !file.live ||
      snap.deviceId !== file.live.deviceId ||
      snap.inode !== file.live.inode ||
      snap.sizeBytes !== file.live.sizeBytes ||
      snap.mtime !== file.live.mtime ||
      snap.linkCount !== file.live.linkCount
    )
      return {
        status: "reconciliation_required" as const,
        filesRecycled: 0,
        ...successReason("successMessage.retirement.diskChanged"),
      };
    expectedContent[file.id] = snap;
  }
  const title = await db
    .selectFrom("audiobook_editions as e")
    .innerJoin("works as w", "w.identity_id", "e.work_identity_id")
    .select(["w.title", "e.subtitle"])
    .where("e.identity_id", "=", input.editionId)
    .executeTakeFirst();
  const result = await commands.retireAudiobookRepresentation(
    {
      editionId: input.editionId,
      representationId: input.representationId,
      replacementRepresentationId: review.replacementRepresentationId,
      expectedFileIds: facts.facts.map((file) => file.id),
      expectedContent,
      title: title
        ? title.subtitle
          ? `${title.title}: ${title.subtitle}`
          : title.title
        : input.editionId,
      authorize: input.authorize,
      createdBy: input.createdBy,
    },
    correlationId
  );
  return {
    status: result.status,
    filesRecycled: result.filesRecycled,
    reason: result.reason,
    ...(result.reasonMessage ? { reasonMessage: result.reasonMessage } : {}),
    ...(result.planId ? { planId: result.planId } : {}),
  };
}

// ---- edition page view --------------------------------------------------------------------------

async function chapterConsistency(
  db: Db,
  editionId: string,
  reps: Awaited<ReturnType<typeof representationRows>>
): Promise<AudiobookRepresentationPlan["chapters"]> {
  const timeline = await db
    .selectFrom("audiobook_chapters")
    .select((eb) => [
      eb.fn.countAll<number>().as("n"),
      eb.fn.max(sql<number>`coalesce(end_seconds, start_seconds)`).as("end"),
    ])
    .where("edition_identity_id", "=", editionId)
    .executeTakeFirst();
  const def = reps.find((rep) => rep.status === "filled" && rep.is_default === 1);
  if (!timeline || Number(timeline.n) === 0 || !def)
    return { state: "none", ...successReason("successMessage.chapters.none") };
  const duration = def.total_duration_seconds;
  const end = timeline.end === null ? null : Number(timeline.end);
  if (duration === null || end === null)
    return { state: "consistent", ...successReason("successMessage.chapters.noDuration") };
  const tolerance = Math.max(2, duration * 0.01);
  return Math.abs(end - duration) <= tolerance
    ? { state: "consistent", ...successReason("successMessage.chapters.consistent") }
    : {
        state: "needs_refresh",
        ...successReason("successMessage.chapters.refresh", {
          apiValue0: String(Math.round(end)),
          apiValue1: String(Math.round(duration)),
        }),
      };
}

export interface AudiobookRepresentationPlan {
  editionId: string;
  cutoff: AudiobookCutoffEvaluation & { reasonMessage?: ApiMessageDescriptor };
  wish:
    | (AudiobookRepresentationWish & {
        acquiring: boolean;
        admission: AudiobookAlternateAdmissibility;
      })
    | null;
  history: AudiobookRepresentationWish[];
  /**
   * Whether the edition chapter timeline still fits the default copy. Extra copies never rewrite
   * chapters, so after the default switches to a copy of a different length the operator is told to
   * refresh them (chapter editor or re-import) instead of Mediarr guessing a timeline.
   */
  chapters: {
    state: "none" | "consistent" | "needs_refresh";
    reason: string;
    reasonMessage?: ApiMessageDescriptor;
  };
  representations: {
    id: string;
    kind: string;
    container: string | null;
    codec: string | null;
    status: string;
    isDefault: boolean;
    source: string;
    role: "current" | "alternative" | "superseded" | "retired" | "incomplete";
    partCount: number;
  }[];
}

/** Read-only, snapshot-consistent view for the edition page and the explanation. */
export async function audiobookRepresentationPlan(
  db: Db,
  editionId: string
): Promise<AudiobookRepresentationPlan> {
  if (!UUID.test(editionId)) throw notFound();
  return snapshot(db, async (trx) => {
    const edition = await trx
      .selectFrom("audiobook_editions")
      .select("identity_id")
      .where("identity_id", "=", editionId)
      .executeTakeFirst();
    if (!edition) throw notFound();
    const cutoffView = await evaluateEditionCutoffView(trx, editionId);
    const cutoff = {
      ...cutoffView.evaluation,
      ...(cutoffView.reasonMessage ? { reasonMessage: cutoffView.reasonMessage } : {}),
    };
    let open: AudiobookRepresentationWish | null = null;
    try {
      open = await readOpenAudiobookRepresentationWish(trx, editionId);
    } catch {
      open = null;
    }
    const history = await listAudiobookRepresentationWishes(trx, editionId, 10).catch(() => []);
    const state = open ? await audiobookWishAcquisitionState(trx, open).catch(() => null) : null;
    const wish = open
      ? {
          ...open,
          acquiring: state?.acquiring ?? false,
          admission: await audiobookAlternateAdmissibility(trx, editionId, open.id),
        }
      : null;
    const reps = await representationRows(trx, editionId);
    const supersededIds = new Set(
      history
        .filter((entry) => entry.purpose === "upgrade" && entry.status === "filled")
        .map((entry) => entry.sourceRepresentationId)
        .filter((id): id is string => id !== null)
    );
    const alternativeIds = new Set(
      history.map((entry) => entry.representationId).filter((id): id is string => id !== null)
    );
    const chapters = await chapterConsistency(trx, editionId, reps);
    return {
      editionId,
      cutoff,
      wish,
      chapters,
      history: history.filter((entry) => entry.id !== open?.id),
      representations: reps.map((rep) => ({
        id: rep.id,
        kind: rep.kind,
        container: rep.container,
        codec: audiobookContainerCodec(rep.container),
        status: rep.status,
        isDefault: rep.is_default === 1,
        source: rep.source,
        partCount: rep.part_count,
        role:
          rep.status === "retired"
            ? "retired"
            : rep.status !== "filled"
              ? "incomplete"
              : supersededIds.has(rep.id)
                ? "superseded"
                : alternativeIds.has(rep.id) && rep.is_default !== 1
                  ? "alternative"
                  : "current",
      })),
    };
  });
}

/** Bounded SQL for the cutoff Hunt: monitored editions with a wanted wish or an unmet cutoff. */
export async function listAudiobookCutoffHuntTargets(
  db: Db,
  afterEditionId: string | null,
  limit: number
): Promise<{
  targets: { resourceRef: string; cursorKey: `a:${string}` }[];
  nextCursor: string | null;
  complete: boolean;
}> {
  if (afterEditionId !== null && !UUID.test(afterEditionId))
    throw new Error("Invalid Audio Edition cursor");
  const pageLimit = Math.max(1, Math.min(200, limit));
  let query = db
    .selectFrom("audiobook_editions as e")
    .innerJoin("works as w", "w.identity_id", "e.work_identity_id")
    .innerJoin("authors as a", "a.identity_id", "w.author_identity_id")
    .select([
      "e.identity_id as id",
      sql<boolean>`exists (
        select 1 from grabs g
        where g.resource_ref = 'audiobook-edition:' || e.identity_id
          and g.status in ('pending', 'dispatching', 'dispatch_unknown', 'reconciliation_required', 'sent', 'downloading', 'completed')
      )`.as("hasActiveGrab"),
      sql<boolean>`exists (
        select 1 from acquisition_exclusions x
        where x.cleared_at is null
          and (
            x.scope_type = 'global'
            or (x.scope_type = 'domain' and x.domain = 'audiobook')
            or (x.scope_type = 'item' and x.resource_ref = 'audiobook-edition:' || e.identity_id)
          )
      )`.as("hasExclusion"),
    ])
    .where("e.monitored", "=", 1)
    .where("w.monitored", "=", 1)
    .where("a.monitored", "=", 1)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom("audiobook_representations as r")
          .select("r.id")
          .whereRef("r.edition_identity_id", "=", "e.identity_id")
          .where("r.status", "=", "filled")
      )
    )
    .orderBy("e.identity_id")
    .limit(pageLimit);
  if (afterEditionId !== null) query = query.where("e.identity_id", ">", afterEditionId);
  const rows = await query.execute();
  const targets: { resourceRef: string; cursorKey: `a:${string}` }[] = [];
  for (const row of rows) {
    if (row.hasActiveGrab || row.hasExclusion) continue;
    let open: AudiobookRepresentationWish | null;
    try {
      open = await readOpenAudiobookRepresentationWish(db, row.id);
    } catch {
      continue;
    }
    const admissible = open
      ? (await audiobookAlternateAdmissibility(db, row.id, open.id)).kind === "alternate"
      : (await evaluateEditionCutoff(db, row.id)).state === "unmet";
    if (!admissible) continue;
    targets.push({ resourceRef: `audiobook-edition:${row.id}`, cursorKey: `a:${row.id}` });
  }
  return {
    targets,
    nextCursor: rows.length ? rows[rows.length - 1]!.id : afterEditionId,
    complete: rows.length < pageLimit,
  };
}
