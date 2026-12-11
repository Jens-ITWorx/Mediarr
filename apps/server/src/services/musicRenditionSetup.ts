import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import {
  withMusicEditionWrite,
  withMusicRepresentationWrite,
  withRepresentationWrite,
} from "@mediarr/domain";
import { assertCapability } from "@mediarr/effects";
import { EventLog, type DomainEvent } from "@mediarr/jobs";
import {
  captureMusicImportBinding,
  captureMusicRenditionBinding,
  assertMusicRenditionBinding,
  readMusicRenditionPreparationPolicy,
  validateMusicRenditionRoot,
  validateMusicRenditionSetupProfile,
} from "@mediarr/soulseek";
import { readMusicRepresentationReadiness } from "./musicRepresentationReadiness.js";
import type { Runtime } from "./runtime.js";

type SetupRuntime = Pick<Runtime, "authorizeDatabaseMutation"> & {
  events: Pick<Runtime["events"], "publishCommitted">;
};
const targetSchema = z
  .object({
    albumId: z.string().uuid(),
    editionId: z.string().uuid(),
    profileId: z.string().uuid(),
  })
  .strict();
const inputSchema = targetSchema
  .extend({
    actorUserId: z.string().uuid(),
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
    correlationId: z.string().min(1).max(256),
  })
  .strict();
type Target = z.infer<typeof targetSchema>;
const conflict = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.music_setup_changed_or_requires_a5356c3966"),
    409
  );
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const bounded = (db: Db, column: string, maximum: number) => {
  const bytes = isPostgresDb(db)
    ? sql<number>`octet_length(${sql.ref(column)})`
    : sql<number>`length(cast(${sql.ref(column)} as blob))`;
  return sql<string | null>`case when ${bytes} <= ${maximum} then ${sql.ref(column)} else null end`;
};

async function authority(db: Db, runtime: SetupRuntime, actorUserId: string) {
  let query = db
    .selectFrom("users")
    .select("id")
    .where("id", "=", actorUserId)
    .where("role", "=", "admin")
    .where("disabled_at", "is", null);
  if (db.isTransaction && isPostgresDb(db)) query = query.forShare().noWait();
  const verify = async () => {
    if (!(await query.executeTakeFirst()))
      throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
    let settings = db
      .selectFrom("app_settings")
      .select(["key", bounded(db, "value", 32).as("value")])
      .where("key", "in", ["runtime.mode", "runtime.denyAllSideEffects"]);
    if (db.isTransaction && isPostgresDb(db)) settings = settings.forShare().noWait();
    for (const row of await settings.execute())
      if (
        (row.key === "runtime.denyAllSideEffects" && row.value !== "0") ||
        (row.key === "runtime.mode" &&
          !["normal", "paused", "maintenance", "safe", "drain"].includes(row.value ?? ""))
      )
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.music_setup_is_disabled_in_3774558e8c"),
          503
        );
  };
  await verify();
  const grant = await runtime.authorizeDatabaseMutation(db, "music.rendition.prepare");
  if (!grant)
    throw new AppError(
      ErrorCode.EFFECT_DENIED,
      applicationMessage("apiMessage.music_setup_is_disabled_in_3774558e8c"),
      503
    );
  assertCapability(grant, "DB_MUTATE", "music.rendition.prepare");
  await verify();
}

export async function musicRenditionSetupAccess(
  db: Db,
  runtime: SetupRuntime,
  actorUserId: string
) {
  try {
    await authority(db, runtime, actorUserId);
    return { canPrepare: true, reason: null };
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== ErrorCode.EFFECT_DENIED) throw error;
    return { canPrepare: false, reason: "Music setup is disabled in the current runtime mode" };
  }
}

async function read(db: Db, target: Target, ownIds: string[] = []) {
  const content = await captureMusicImportBinding(db, target.albumId);
  if (content.editionId !== target.editionId) throw conflict();
  let existingQuery = db
    .selectFrom("music_representations")
    .innerJoin("album_editions", "album_editions.id", "music_representations.edition_id")
    .select("music_representations.id")
    .where("album_editions.album_group_identity_id", "=", target.albumId)
    .limit(1);
  if (ownIds.length)
    existingQuery = existingQuery.where("music_representations.id", "not in", ownIds);
  const existing = await existingQuery.executeTakeFirst();
  if (existing) throw conflict();
  const raw = await db
    .selectFrom("representation_profiles")
    .select(["id", "domain", "is_default", "updated_at"])
    .select(bounded(db, "name", 320).as("name"))
    .select(bounded(db, "slots", 65536).as("slots"))
    .where("id", "=", target.profileId)
    .executeTakeFirst();
  const { profile, slots } = validateMusicRenditionSetupProfile(raw);
  const evidence = [];
  for (const slot of slots) {
    const root = validateMusicRenditionRoot(
      await db
        .selectFrom("root_folders")
        .select(["id", "domain"])
        .select(bounded(db, "path", 8192).as("path"))
        .select(bounded(db, "label", 256).as("label"))
        .where("id", "=", slot.rootFolderId!)
        .executeTakeFirst()
    );
    const quality = await readMusicRenditionPreparationPolicy(db, content, root.id);
    const goal = slot.audioTarget!;
    if (
      (goal.tier === "lossy" && quality.policy.minFormatTier === "lossless") ||
      (quality.policy.renditionTarget &&
        (quality.policy.renditionTarget.tier !== goal.tier ||
          (quality.policy.renditionTarget.codec !== undefined &&
            quality.policy.renditionTarget.codec !== goal.codec)))
    )
      throw conflict();
    evidence.push({ slot, root, quality });
  }
  return { content, profile, evidence, revision: hash({ content, profile, evidence }) };
}

function publicView(snapshot: Awaited<ReturnType<typeof read>>) {
  return {
    version: 1 as const,
    albumId: snapshot.content.albumIdentityId,
    editionId: snapshot.content.editionId,
    profile: { id: snapshot.profile.id, name: snapshot.profile.name },
    revision: snapshot.revision,
    canActivate: false as const,
    slots: snapshot.evidence.map(({ slot, root, quality }) => ({
      key: slot.key,
      label: slot.label,
      required: slot.required,
      clientTag: slot.clientTag,
      target: slot.audioTarget!,
      root: { id: root.id, label: root.label },
      policy: quality.policy,
      provenance: quality.provenance,
    })),
  };
}

/** Read-only initial preparation review. No slot identity or activation is inferred. */
export async function previewMusicRenditionSetup(db: Db, input: unknown) {
  const target = targetSchema.parse(input);
  try {
    if (db.isTransaction) {
      if (!(await hasConsistentReadIsolation(db))) throw conflict();
      return publicView(await read(db, target));
    }
    const transaction = db.transaction();
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(async (trx) => publicView(await read(trx, target)));
  } catch {
    throw conflict();
  }
}

/** Initial assignment only. Existing configurations cannot be rewritten or detached by this action. */
export async function prepareMusicRenditions(db: Db, runtime: SetupRuntime, raw: unknown) {
  const parsed = inputSchema.safeParse(raw);
  if (!parsed.success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_music_setup_review_fe1df274d9"), 400);
  const input = parsed.data;
  if (db.isTransaction) throw conflict();
  await authority(db, runtime, input.actorUserId);
  let event: DomainEvent | undefined;
  const transaction = db.transaction();
  const result = await (
    isPostgresDb(db) ? transaction.setIsolationLevel("read committed") : transaction
  ).execute((trx) =>
    withRepresentationWrite(trx, (fenced) =>
      withMusicEditionWrite(fenced, input.editionId, async (admitted) => {
        await authority(admitted, runtime, input.actorUserId);
        const snapshot = await read(admitted, input);
        if (snapshot.revision !== input.expectedRevision) throw conflict();
        const ids = snapshot.evidence.map(() => randomUUID());
        await admitted
          .insertInto("music_representations")
          .values(
            snapshot.evidence.map(({ slot, root }, i) => ({
              id: ids[i]!,
              edition_id: input.editionId,
              profile_id: input.profileId,
              root_folder_id: root.id,
              slot_key: slot.key,
              audio_target: JSON.stringify(slot.audioTarget),
              configuration_revision: snapshot.revision,
              status: "prepared" as const,
              created_at: nowIso(),
            }))
          )
          .execute();
        const bindings = [];
        for (const representationId of ids)
          bindings.push(
            await withMusicRepresentationWrite(
              admitted,
              { albumId: input.albumId, editionId: input.editionId, representationId },
              (writer) =>
                captureMusicRenditionBinding(writer, {
                  albumIdentityId: input.albumId,
                  editionId: input.editionId,
                  representationId,
                })
            )
          );
        await authority(admitted, runtime, input.actorUserId);
        event = await new EventLog(admitted).append("music.renditions.prepared", {
          resourceRef: `album:${input.albumId}`,
          correlationId: input.correlationId,
          payload: {
            actorUserId: input.actorUserId,
            albumId: input.albumId,
            editionId: input.editionId,
            profileId: input.profileId,
            reviewedRevision: snapshot.revision,
            representationIds: ids,
          },
        });
        await authority(admitted, runtime, input.actorUserId);
        // Finish admission before closing the reviewed configuration and saved-binding checks.
        await authority(admitted, runtime, input.actorUserId);
        if ((await read(admitted, input, ids)).revision !== snapshot.revision) throw conflict();
        for (const binding of bindings)
          await withMusicRepresentationWrite(
            admitted,
            {
              albumId: input.albumId,
              editionId: input.editionId,
              representationId: binding.representationId,
            },
            (writer) => assertMusicRenditionBinding(writer, binding)
          );
        // The current readiness reader requires a consistent snapshot on PG, not a writer transaction.
        return ids;
      })
    )
  );
  if (event) {
    try {
      await runtime.events.publishCommitted(event);
    } catch {
      /* Durable audit remains authoritative. */
    }
  }
  const view = await readMusicRepresentationReadiness(db, input.albumId);
  if (view.slots.length !== result.length) throw conflict();
  return view;
}
