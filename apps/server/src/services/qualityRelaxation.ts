import { randomUUID } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { nowIso, type Db, type QualityRelaxationsTable } from "@mediarr/database";
import { relaxableQualities, type DecisionPolicy } from "@mediarr/release-engine";
import { loadDefaultPolicy } from "./policy.js";
import type { Runtime } from "./runtime.js";

/**
 * OP082 — "re-search with a temporarily lower quality". The quality profile is NEVER edited: an
 * operator records one extra quality for ONE item, and exactly one guarded `acquire.search` job
 * carries it. The exception is time-boxed (the job must run before it expires), never persisted
 * into a delay intent, and ends with that search — whatever it found. Cutoff and upgrade rules are
 * unchanged, so a grab at the lower quality stays below cutoff and normal upgrades continue.
 */

export const RELAXATION_MIN_HOURS = 1;
export const RELAXATION_MAX_HOURS = 72;

export interface QualityRelaxationView {
  id: string;
  extraQuality: string;
  representation: string | null;
  status: QualityRelaxationsTable["status"];
  outcome: string | null;
  createdAt: string;
  expiresAt: string;
  finishedAt: string | null;
  grabId: string | null;
}

export interface QualityRelaxationOptions {
  resourceRef: string;
  representation: string | null;
  eligible: boolean;
  /** stable reason code when not eligible */
  reason: "unsupported_domain" | "select_representation" | "no_lower_quality" | "pending" | null;
  profile: { id: string | null; name: string | null; allowed: string[]; cutoff: string; upgradesAllowed: boolean } | null;
  choices: string[];
  history: QualityRelaxationView[];
}

const SUPPORTED = /^(movie|episode):[^:]+$/;

function view(row: QualityRelaxationsTable): QualityRelaxationView {
  return {
    id: row.id,
    extraQuality: row.extra_quality,
    representation: row.representation_slot,
    // a pending exception whose window passed without its search running reads as expired
    status: row.status === "pending" && row.expires_at <= nowIso() ? "expired" : row.status,
    outcome: row.outcome,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    finishedAt: row.finished_at,
    grabId: row.grab_id,
  };
}

async function effectivePolicy(
  db: Db,
  runtime: Pick<Runtime, "orchestrator">,
  resourceRef: string,
  representation: string | null
): Promise<DecisionPolicy | "select_representation"> {
  const fallback = await loadDefaultPolicy(db);
  try {
    const context = await runtime.orchestrator.resolveCurrentDecisionContext(
      resourceRef,
      fallback,
      representation ? { representationSlotKey: representation } : {},
      db
    );
    return context.policy;
  } catch (error) {
    if (error instanceof Error && error.name === "RepresentationSlotUnresolvedError")
      return "select_representation";
    throw error;
  }
}

async function activeRelaxation(db: Db, resourceRef: string, now: string) {
  return db
    .selectFrom("quality_relaxations")
    .select("id")
    .where("resource_ref", "=", resourceRef)
    .where("status", "=", "pending")
    .where("expires_at", ">", now)
    .executeTakeFirst();
}

export async function readQualityRelaxationOptions(
  db: Db,
  runtime: Pick<Runtime, "orchestrator">,
  resourceRef: string,
  representation: string | null
): Promise<QualityRelaxationOptions> {
  const history = (
    await db
      .selectFrom("quality_relaxations")
      .selectAll()
      .where("resource_ref", "=", resourceRef)
      .orderBy("created_at", "desc")
      .limit(10)
      .execute()
  ).map(view);
  const base = { resourceRef, representation, history };
  if (!SUPPORTED.test(resourceRef))
    return { ...base, eligible: false, reason: "unsupported_domain", profile: null, choices: [] };
  const policy = await effectivePolicy(db, runtime, resourceRef, representation);
  if (policy === "select_representation")
    return { ...base, eligible: false, reason: "select_representation", profile: null, choices: [] };
  const profileName = policy.profileId
    ? ((
        await db
          .selectFrom("quality_profiles")
          .select("name")
          .where("id", "=", policy.profileId)
          .executeTakeFirst()
      )?.name ?? null)
    : null;
  const choices = relaxableQualities(policy);
  const pending = await activeRelaxation(db, resourceRef, nowIso());
  return {
    ...base,
    eligible: choices.length > 0 && !pending,
    reason: pending ? "pending" : choices.length === 0 ? "no_lower_quality" : null,
    profile: {
      id: policy.profileId ?? null,
      name: profileName,
      allowed: [...policy.allowedQualities],
      cutoff: policy.cutoff,
      upgradesAllowed: policy.upgradesAllowed,
    },
    choices,
  };
}

type RefusalKey =
  | "apiMessage.qualityRelaxation.unsupported"
  | "apiMessage.qualityRelaxation.window"
  | "apiMessage.qualityRelaxation.selectRepresentation"
  | "apiMessage.qualityRelaxation.notRelaxable"
  | "apiMessage.qualityRelaxation.pending";

function refuse(key: RefusalKey, status = 409): never {
  throw new AppError(
    status === 400 ? ErrorCode.VALIDATION_FAILED : ErrorCode.CONFLICT,
    applicationMessage(key),
    status
  );
}

/**
 * Records the exception and queues its one search in the SAME transaction, after the caller's
 * current-authority check (`authorize`). Observe/deny-all refuses before anything is written.
 */
export async function createQualityRelaxation(
  db: Db,
  runtime: Pick<Runtime, "orchestrator" | "engine">,
  input: {
    resourceRef: string;
    representation: string | null;
    quality: string;
    hours: number;
    actorId: string | null;
  },
  authorize: (trx: Db) => Promise<void>
): Promise<{ id: string; jobId: string; expiresAt: string }> {
  if (!SUPPORTED.test(input.resourceRef)) refuse("apiMessage.qualityRelaxation.unsupported", 400);
  if (
    !Number.isInteger(input.hours) ||
    input.hours < RELAXATION_MIN_HOURS ||
    input.hours > RELAXATION_MAX_HOURS
  )
    refuse("apiMessage.qualityRelaxation.window", 400);
  return db.transaction().execute(async (trx) => {
    await authorize(trx);
    const policy = await effectivePolicy(trx, runtime, input.resourceRef, input.representation);
    if (policy === "select_representation") refuse("apiMessage.qualityRelaxation.selectRepresentation");
    if (!relaxableQualities(policy).includes(input.quality as never))
      refuse("apiMessage.qualityRelaxation.notRelaxable");
    const now = nowIso();
    if (await activeRelaxation(trx, input.resourceRef, now))
      refuse("apiMessage.qualityRelaxation.pending");
    const id = randomUUID();
    const expiresAt = new Date(Date.now() + input.hours * 3_600_000).toISOString();
    await trx
      .insertInto("quality_relaxations")
      .values({
        id,
        resource_ref: input.resourceRef,
        representation_slot: input.representation,
        extra_quality: input.quality,
        profile_id: policy.profileId ?? null,
        cutoff: policy.cutoff,
        actor_id: input.actorId,
        status: "pending",
        job_id: null,
        grab_id: null,
        outcome: null,
        created_at: now,
        expires_at: expiresAt,
        finished_at: null,
      })
      .execute();
    const job = await runtime.engine.enqueueInTransaction(
      trx,
      "acquire.search",
      {
        resourceRef: input.resourceRef,
        ...(input.representation ? { representationSlot: input.representation } : {}),
        qualityRelaxationId: id,
      },
      { resourceRef: input.resourceRef, idempotencyKey: `quality-relaxation:${id}` }
    );
    await trx
      .updateTable("quality_relaxations")
      .set({ job_id: job.id })
      .where("id", "=", id)
      .execute();
    return { id, jobId: job.id, expiresAt };
  });
}

/**
 * Job-side admission: the relaxation applies only while it is pending, unexpired and bound to the
 * exact item and representation the job searches. Anything else ends it without widening.
 */
export async function admitRelaxedSearch(
  db: Db,
  id: string,
  resourceRef: string,
  representation: string | null
): Promise<{ id: string; extraQuality: string } | { refused: string }> {
  const row = await db
    .selectFrom("quality_relaxations")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();
  if (!row || row.status !== "pending") return { refused: "relaxation is no longer pending" };
  const finish = async (status: QualityRelaxationsTable["status"], outcome: string) => {
    await db
      .updateTable("quality_relaxations")
      .set({ status, outcome, finished_at: nowIso() })
      .where("id", "=", id)
      .where("status", "=", "pending")
      .execute();
    return { refused: outcome };
  };
  if (row.resource_ref !== resourceRef || (row.representation_slot ?? null) !== representation)
    return finish("refused", "relaxation does not belong to this search");
  if (row.expires_at <= nowIso()) return finish("expired", "the time window ended before the search ran");
  return { id: row.id, extraQuality: row.extra_quality };
}

/** Ends the exception with what its one search did; the profile applies again from here on. */
export async function finishRelaxedSearch(
  db: Db,
  id: string,
  result: { grabbed: boolean; grabId: string | null; reason: string | null }
): Promise<void> {
  await db
    .updateTable("quality_relaxations")
    .set({
      status: result.grabbed ? "grabbed" : "no_result",
      grab_id: result.grabId,
      outcome: (result.reason ?? (result.grabbed ? "grabbed" : "no acceptable candidate")).slice(0, 300),
      finished_at: nowIso(),
    })
    .where("id", "=", id)
    .where("status", "=", "pending")
    .execute();
}
