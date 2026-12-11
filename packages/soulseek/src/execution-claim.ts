import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import {
  MusicEditionWriteError,
  withMusicEditionWrite,
  withMusicRepresentationWrite,
  hasMusicRepresentationWriteAdmission,
  withRepresentationWrite,
} from "@mediarr/domain";
import { MusicFulfillmentConflict, readMusicImportJournal } from "./journal.js";

export interface MusicImportExecutionOwner {
  token: string;
  ownerId: string;
  phase: "physical" | "metadata";
}

type Guard = (trx: Db) => Promise<void>;

function validatedOwner(
  owner: MusicImportExecutionOwner,
  physicalOnly = false
): MusicImportExecutionOwner {
  const identifier = (value: unknown): value is string =>
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    /^[A-Za-z0-9._:-]+$/.test(value);
  if (
    !owner ||
    !identifier(owner.token) ||
    !identifier(owner.ownerId) ||
    (owner.phase !== "physical" && owner.phase !== "metadata") ||
    (physicalOnly && owner.phase !== "physical")
  )
    throw new MusicFulfillmentConflict("Invalid Music execution owner");
  return { token: owner.token, ownerId: owner.ownerId, phase: owner.phase };
}

async function readIntent(db: Db, planId: string) {
  // Ownership checks never hydrate the repeated album binding or journal payload.
  const bytes = (column: string) =>
    isPostgresDb(db)
      ? sql<number>`octet_length(coalesce(${sql.ref(column)}, ''))`
      : sql<number>`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;
  const row = await db
    .selectFrom("music_import_fulfillments")
    .select([
      "edition_id",
      "status",
      "file_asset_id",
      "completed_at",
      "execution_token",
      "execution_owner",
      "execution_phase",
    ])
    .where("plan_id", "=", planId)
    .where(bytes("execution_token"), "<=", 256)
    .where(bytes("execution_owner"), "<=", 256)
    .where(bytes("execution_phase"), "<=", 8)
    .executeTakeFirst();
  if (!row || row.status !== "pending" || row.file_asset_id !== null || row.completed_at !== null)
    throw new MusicFulfillmentConflict("Music execution intent is missing or no longer pending");
  return row;
}

function assertOwner(
  intent: Awaited<ReturnType<typeof readIntent>>,
  owner: MusicImportExecutionOwner
): void {
  if (
    intent.execution_token !== owner.token ||
    intent.execution_owner !== owner.ownerId ||
    intent.execution_phase !== owner.phase
  )
    throw new MusicFulfillmentConflict("Music execution ownership changed; review required");
}

async function withIntentAdmission<T>(
  db: Db,
  planId: string,
  edit: (trx: Db) => Promise<T>
): Promise<T> {
  const admitted = async (trx: Db) => {
    if (isPostgresDb(trx) && (await hasConsistentReadIsolation(trx)))
      throw new MusicEditionWriteError(
        "Music execution claims require a fresh READ COMMITTED transaction; retry."
      );
    return withRepresentationWrite(trx, async (fenced) => {
      const rendition = await fenced
        .selectFrom("music_rendition_imports as anchor")
        .innerJoin("album_editions as edition", "edition.id", "anchor.edition_id")
        .select([
          "anchor.representation_id",
          "anchor.edition_id",
          "edition.album_group_identity_id",
        ])
        .where("anchor.plan_id", "=", planId)
        .executeTakeFirst();
      const lockIntent = async (locked: Db, editionId: string) => {
        await locked
          .updateTable("music_import_fulfillments")
          .set({ status: sql.ref("status") })
          .where("plan_id", "=", planId)
          .execute();
        if ((await readIntent(locked, planId)).edition_id !== editionId)
          throw new MusicFulfillmentConflict();
        return edit(locked);
      };
      if (rendition) {
        if (hasMusicRepresentationWriteAdmission(fenced, rendition.representation_id))
          return lockIntent(fenced, rendition.edition_id);
        return withMusicRepresentationWrite(
          fenced,
          {
            albumId: rendition.album_group_identity_id,
            editionId: rendition.edition_id,
            representationId: rendition.representation_id,
          },
          (locked) => lockIntent(locked, rendition.edition_id)
        );
      }
      // Legacy intents retain edition admission; the shared configuration fence precedes reads.
      const edition = await fenced
        .updateTable("album_editions")
        .set({ disc_count: sql.ref("disc_count") })
        .where(
          "id",
          "in",
          fenced
            .selectFrom("music_import_fulfillments")
            .select("edition_id")
            .where("plan_id", "=", planId)
        )
        .returning("id")
        .executeTakeFirst();
      if (!edition)
        throw new MusicFulfillmentConflict("Music execution edition or intent is missing");
      return withMusicEditionWrite(fenced, edition.id, (locked) => lockIntent(locked, edition.id));
    });
  };
  if (db.isTransaction) return admitted(db);
  const transaction = db.transaction();
  return (isPostgresDb(db) ? transaction.setIsolationLevel("read committed") : transaction).execute(
    admitted
  );
}

async function assertUntouchedJournal(db: Db, planId: string): Promise<void> {
  const { journal, steps } = await readMusicImportJournal(db, planId);
  if (
    !["planned", "failed", "needs_review"].includes(journal.status) ||
    journal.completed_at !== null
  )
    throw new MusicFulfillmentConflict("Music import journal is not wholly unstarted");
  const kinds = new Set([
    "mkdir",
    "hardlink",
    "reflink",
    "copy",
    "place",
    "verify",
    "unlink",
    "recycle",
  ]);
  for (const [index, step] of steps.entries()) {
    if (
      step.state !== "pending" ||
      step.attempt !== 0 ||
      step.started_at !== null ||
      step.finished_at !== null ||
      step.error !== null ||
      step.step_index !== index ||
      !kinds.has(step.kind)
    )
      throw new MusicFulfillmentConflict(
        "Music import journal has touched or ambiguous operations"
      );
    let expected: unknown;
    try {
      expected = JSON.parse(step.expected);
    } catch {
      throw new MusicFulfillmentConflict("Invalid Music journal evidence");
    }
    if (
      !expected ||
      typeof expected !== "object" ||
      Array.isArray(expected) ||
      Object.hasOwn(expected, "targetReceipt")
    )
      throw new MusicFulfillmentConflict(
        "Music import journal has ambiguous evidence or a placement receipt"
      );
  }
}

/** Explicit reviewed admission only; a legacy null owner never authorizes execution by itself. */
export async function claimMusicImportExecution(
  db: Db,
  planId: string,
  owner: MusicImportExecutionOwner,
  guard: Guard
): Promise<void> {
  const claim = validatedOwner(owner, true);
  if (typeof guard !== "function")
    throw new MusicFulfillmentConflict("Music execution requires current authority");
  await withIntentAdmission(db, planId, async (trx) => {
    await guard(trx);
    const intent = await readIntent(trx, planId);
    if (
      intent.execution_token !== null ||
      intent.execution_owner !== null ||
      intent.execution_phase !== null
    )
      throw new MusicFulfillmentConflict(
        "Music import execution is already owned; no automatic takeover is permitted"
      );
    await assertUntouchedJournal(trx, planId);
    const result = await trx
      .updateTable("music_import_fulfillments")
      .set({
        execution_token: claim.token,
        execution_owner: claim.ownerId,
        execution_phase: claim.phase,
      })
      .where("plan_id", "=", planId)
      .where("status", "=", "pending")
      .where("execution_token", "is", null)
      .where("execution_owner", "is", null)
      .where("execution_phase", "is", null)
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) !== 1) throw new MusicFulfillmentConflict();
  });
}

/** In a caller transaction, retains edition/track/intent admission until that transaction ends. */
export async function assertMusicImportExecution(
  db: Db,
  planId: string,
  owner: MusicImportExecutionOwner
): Promise<void> {
  const claim = validatedOwner(owner);
  const check = async (trx: Db) => {
    assertOwner(await readIntent(trx, planId), claim);
  };
  if (db.isTransaction) await withIntentAdmission(db, planId, check);
  else await check(db);
}

/** Caller must have fully unwound its executor. Never releases a touched or another owner's claim. */
export async function releaseUntouchedMusicImportExecution(
  db: Db,
  planId: string,
  owner: MusicImportExecutionOwner,
  guard: Guard
): Promise<void> {
  const claim = validatedOwner(owner, true);
  if (typeof guard !== "function")
    throw new MusicFulfillmentConflict("Music execution requires current authority");
  await withIntentAdmission(db, planId, async (trx) => {
    await guard(trx);
    assertOwner(await readIntent(trx, planId), claim);
    await assertUntouchedJournal(trx, planId);
    const result = await trx
      .updateTable("music_import_fulfillments")
      .set({ execution_token: null, execution_owner: null, execution_phase: null })
      .where("plan_id", "=", planId)
      .where("status", "=", "pending")
      .where("execution_token", "=", claim.token)
      .where("execution_owner", "=", claim.ownerId)
      .where("execution_phase", "=", claim.phase)
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) !== 1) throw new MusicFulfillmentConflict();
  });
}
