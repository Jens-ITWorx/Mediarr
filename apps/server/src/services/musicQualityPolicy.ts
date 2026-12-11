import { applicationMessage } from "@mediarr/contracts/api-messages";
import { z } from "zod";
import {
  AppError,
  ErrorCode,
  AudioRenditionTargetSchema,
  type AudioRenditionTarget,
} from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { PolicyRepository, withMusicEditionWrite, withPolicyWrite } from "@mediarr/domain";
import { assertCapability } from "@mediarr/effects";
import { EventLog, type DomainEvent } from "@mediarr/jobs";
import {
  MusicQualityPolicyError,
  readMusicArtistQualityPolicy,
  readMusicQualityPolicy,
  type MusicQualityTarget,
} from "@mediarr/soulseek";
import type { Runtime } from "./runtime.js";

type QualityRuntime = Pick<Runtime, "authorizeDatabaseMutation" | "events">;
type Field = "requireComplete" | "minFormatTier";
type Values = {
  requireComplete: boolean;
  minFormatTier: "lossless" | "lossy";
  renditionTarget?: AudioRenditionTarget;
};
export interface MusicQualityView {
  albumId: string;
  editionId: string | null;
  revision: string | null;
  status: "ready" | "blocked";
  effective: Values | null;
  overrides: {
    requireComplete: boolean | null;
    minFormatTier: "lossless" | "lossy" | null;
    renditionTarget?: AudioRenditionTarget | null;
  };
  provenance:
    | (Record<Field, { scopeType: string; scopeId: string | null }> & {
        renditionTarget?: { scopeType: string; scopeId: string | null };
      })
    | null;
  access: { canEdit: boolean; reason: string | null };
}
export interface MusicArtistQualityView extends Omit<MusicQualityView, "albumId" | "editionId"> {
  artistId: string;
}
export const musicQualityUpdateSchema = z
  .object({
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
    set: z
      .object({
        requireComplete: z.boolean().optional(),
        minFormatTier: z.enum(["lossless", "lossy"]).optional(),
        renditionTarget: AudioRenditionTargetSchema.optional(),
      })
      .strict(),
    reset: z.array(z.enum(["requireComplete", "minFormatTier", "renditionTarget"])).max(3),
  })
  .strict()
  .refine(
    (b) =>
      Object.keys(b.set).length + b.reset.length > 0 &&
      new Set(b.reset).size === b.reset.length &&
      b.reset.every((field) => !(field in b.set)),
    "Changes must be nonempty and disjoint"
  );

async function target(db: Db, albumId: string): Promise<MusicQualityTarget> {
  const album = await db
    .selectFrom("album_groups")
    .select(["identity_id", "release_year"])
    .where("identity_id", "=", albumId)
    .executeTakeFirst();
  if (!album) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_album_not_found_d6403c7984"), 404);
  const editions = await db
    .selectFrom("album_editions")
    .select(["id", "is_default"])
    .where("album_group_identity_id", "=", albumId)
    .orderBy("id")
    .limit(65)
    .execute();
  const defaults = editions.filter((edition) => edition.is_default === 1);
  const selected =
    defaults.length === 1 ? defaults[0] : editions.length === 1 ? editions[0] : undefined;
  if (!selected || defaults.length > 1 || editions.length > 64)
    throw new MusicQualityPolicyError("Select an unambiguous Music edition before editing quality");
  return { albumIdentityId: albumId, editionId: selected.id, releaseYear: album.release_year };
}

async function authority(db: Db, runtime: QualityRuntime, actorUserId: string, lockActor = false) {
  let query = db.selectFrom("users").select(["role", "disabled_at"]).where("id", "=", actorUserId);
  if (lockActor && isPostgresDb(db)) query = query.forShare();
  const actor = await query.executeTakeFirst();
  if (!actor || actor.role !== "admin" || actor.disabled_at)
    throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
  const grant = await runtime.authorizeDatabaseMutation(db, "music.quality-policy.update");
  if (!grant)
    throw new AppError(
      ErrorCode.EFFECT_DENIED,
      applicationMessage("apiMessage.quality_editing_is_disabled_in_b263a47758"),
      503
    );
  assertCapability(grant, "DB_MUTATE", "music.quality-policy.update");
  const current = await query.executeTakeFirst();
  if (!current || current.role !== "admin" || current.disabled_at)
    throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
}

async function ownOverrides(db: Db, scopeType: "entity" | "source", scopeId: string) {
  // Call only after the SQL-bounded policy reader, in the same snapshot or write fence.
  const [assignment] = await new PolicyRepository(db).assignmentsForChain([{ scopeType, scopeId }]);
  const overrides: MusicQualityView["overrides"] = { requireComplete: null, minFormatTier: null };
  for (const field of ["requireComplete", "minFormatTier"] as const) {
    const value = assignment?.fields[field];
    if (
      value === undefined ||
      (value && typeof value === "object" && "$inherit" in value && value.$inherit === true)
    )
      continue;
    if (field === "requireComplete" && typeof value === "boolean")
      overrides.requireComplete = value;
    else if (field === "minFormatTier" && (value === "lossless" || value === "lossy"))
      overrides.minFormatTier = value;
    else throw new MusicQualityPolicyError();
  }
  const rendition = assignment?.fields.renditionTarget;
  if (
    rendition !== undefined &&
    !(
      rendition &&
      typeof rendition === "object" &&
      "$inherit" in rendition &&
      rendition.$inherit === true
    )
  ) {
    const parsed = AudioRenditionTargetSchema.safeParse(rendition);
    if (!parsed.success) throw new MusicQualityPolicyError();
    overrides.renditionTarget = parsed.data;
  }
  return {
    overrides,
    restricted: !!assignment && (!assignment.enabled || !!assignment.conditions?.length),
  };
}

async function view(
  db: Db,
  runtime: QualityRuntime,
  input: { albumId: string; actorUserId: string }
): Promise<MusicQualityView> {
  let selected: MusicQualityTarget | undefined;
  try {
    selected = await target(db, input.albumId);
    const quality = await readMusicQualityPolicy(db, selected);
    const { overrides, restricted } = await ownOverrides(db, "entity", input.albumId);
    let reason: string | null = null;
    try {
      await authority(db, runtime, input.actorUserId);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      reason = error.message;
    }
    if (restricted)
      reason = "This album has disabled or conditional overrides; review them in Policy Studio";
    return {
      albumId: input.albumId,
      editionId: selected.editionId,
      revision: quality.revision,
      status: "ready",
      effective: {
        requireComplete: quality.policy.requireComplete,
        minFormatTier: quality.policy.minFormatTier,
        ...(quality.policy.renditionTarget
          ? { renditionTarget: quality.policy.renditionTarget }
          : {}),
      },
      overrides,
      provenance: {
        ...Object.fromEntries(
          (["requireComplete", "minFormatTier"] as const).map((field) => [
            field,
            {
              scopeType: quality.provenance[field].scopeType,
              scopeId: quality.provenance[field].scopeId,
            },
          ])
        ),
        ...(quality.provenance.renditionTarget
          ? {
              renditionTarget: {
                scopeType: quality.provenance.renditionTarget.scopeType,
                scopeId: quality.provenance.renditionTarget.scopeId,
              },
            }
          : {}),
      } as MusicQualityView["provenance"],
      access: { canEdit: reason === null, reason },
    };
  } catch (error) {
    if (!(error instanceof MusicQualityPolicyError)) throw error;
    return {
      albumId: input.albumId,
      editionId: selected?.editionId ?? null,
      revision: null,
      status: "blocked",
      effective: null,
      overrides: { requireComplete: null, minFormatTier: null },
      provenance: null,
      access: { canEdit: false, reason: error.message },
    };
  }
}

export async function readMusicQualityView(
  db: Db,
  runtime: QualityRuntime,
  input: { albumId: string; actorUserId: string }
) {
  if (db.isTransaction) return view(db, runtime, input);
  const tx = db.transaction();
  return (isPostgresDb(db) ? tx.setIsolationLevel("repeatable read") : tx).execute((trx) =>
    view(trx, runtime, input)
  );
}

export async function updateMusicQualityPolicy(
  db: Db,
  runtime: QualityRuntime,
  input: { albumId: string; actorUserId: string; correlationId: string; body: unknown }
) {
  const parsed = musicQualityUpdateSchema.safeParse(input.body);
  if (!parsed.success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_music_quality_policy_update_281a8e145d"), 400);
  const change = parsed.data;
  let event: DomainEvent | undefined;
  const result = await withPolicyWrite(db, async (trx) => {
    const selected = await target(trx, input.albumId);
    return withMusicEditionWrite(trx, selected.editionId, async (admitted) => {
      await authority(admitted, runtime, input.actorUserId, true);
      const before = await view(admitted, runtime, input);
      if (
        before.status !== "ready" ||
        !before.access.canEdit ||
        before.revision !== change.expectedRevision
      )
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.music_quality_policy_changed_or_6caccb8a7e"),
          409
        );
      const repo = new PolicyRepository(admitted);
      const node = { scopeType: "entity" as const, scopeId: input.albumId };
      if (Object.keys(change.set).length)
        await repo.setFields(node, change.set, { actor: input.actorUserId });
      for (const field of change.reset) await repo.resetField(node, field, input.actorUserId);
      await authority(admitted, runtime, input.actorUserId, true);
      const after = await view(admitted, runtime, input);
      if (after.status !== "ready" || !after.access.canEdit) {
        await authority(admitted, runtime, input.actorUserId, true);
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.music_quality_settings_changed_while_6a85a6457b"),
          409
        );
      }
      event = await new EventLog(admitted).append("music.quality-policy.updated", {
        resourceRef: `album:${input.albumId}`,
        correlationId: input.correlationId,
        payload: {
          actorUserId: input.actorUserId,
          albumId: input.albumId,
          editionId: after.editionId,
          reviewedRevision: before.revision,
          revision: after.revision,
          set: change.set,
          reset: change.reset,
        },
      });
      return after;
    });
  });
  if (event) {
    try {
      await runtime.events.publishCommitted(event);
    } catch {
      /* Committed policy/audit remain authoritative when live publication fails. */
    }
  }
  return result;
}

async function artistView(
  db: Db,
  runtime: QualityRuntime,
  input: { artistId: string; actorUserId: string }
): Promise<MusicArtistQualityView> {
  const artist = await db
    .selectFrom("artists")
    .select("identity_id")
    .where("identity_id", "=", input.artistId)
    .executeTakeFirst();
  if (!artist) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_artist_not_found_d44317502f"), 404);
  try {
    const quality = await readMusicArtistQualityPolicy(db, input.artistId);
    const { overrides, restricted } = await ownOverrides(db, "source", `artist:${input.artistId}`);
    let reason: string | null = null;
    try {
      await authority(db, runtime, input.actorUserId);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      reason = error.message;
    }
    if (restricted)
      reason = "This artist has disabled or conditional overrides; review them in Policy Studio";
    return {
      artistId: input.artistId,
      revision: quality.revision,
      status: "ready",
      effective: {
        requireComplete: quality.policy.requireComplete,
        minFormatTier: quality.policy.minFormatTier,
        ...(quality.policy.renditionTarget
          ? { renditionTarget: quality.policy.renditionTarget }
          : {}),
      },
      overrides,
      provenance: {
        ...Object.fromEntries(
          (["requireComplete", "minFormatTier"] as const).map((field) => [
            field,
            {
              scopeType: quality.provenance[field].scopeType,
              scopeId: quality.provenance[field].scopeId,
            },
          ])
        ),
        ...(quality.provenance.renditionTarget
          ? {
              renditionTarget: {
                scopeType: quality.provenance.renditionTarget.scopeType,
                scopeId: quality.provenance.renditionTarget.scopeId,
              },
            }
          : {}),
      } as MusicArtistQualityView["provenance"],
      access: { canEdit: reason === null, reason },
    };
  } catch (error) {
    if (!(error instanceof MusicQualityPolicyError)) throw error;
    return {
      artistId: input.artistId,
      revision: null,
      status: "blocked",
      effective: null,
      overrides: { requireComplete: null, minFormatTier: null },
      provenance: null,
      access: { canEdit: false, reason: error.message },
    };
  }
}

export async function readMusicArtistQualityView(
  db: Db,
  runtime: QualityRuntime,
  input: { artistId: string; actorUserId: string }
) {
  if (db.isTransaction) return artistView(db, runtime, input);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute((trx) => artistView(trx, runtime, input));
}

export async function updateMusicArtistQualityPolicy(
  db: Db,
  runtime: QualityRuntime,
  input: { artistId: string; actorUserId: string; correlationId: string; body: unknown }
) {
  const parsed = musicQualityUpdateSchema.safeParse(input.body);
  if (!parsed.success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_music_quality_policy_update_281a8e145d"), 400);
  const change = parsed.data;
  let event: DomainEvent | undefined;
  const result = await withPolicyWrite(db, async (trx) => {
    // Preserve artist lifetime without taking locks over its entire album catalog.
    const artist = await trx
      .updateTable("artists")
      .set({ updated_at: sql.ref("updated_at") })
      .where("identity_id", "=", input.artistId)
      .executeTakeFirst();
    if (Number(artist.numUpdatedRows) !== 1)
      throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_artist_not_found_d44317502f"), 404);
    await authority(trx, runtime, input.actorUserId, true);
    const before = await artistView(trx, runtime, input);
    if (
      before.status !== "ready" ||
      !before.access.canEdit ||
      before.revision !== change.expectedRevision
    )
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.artist_quality_settings_changed_or_d3a26822c5"),
        409
      );
    const repository = new PolicyRepository(trx);
    const node = { scopeType: "source" as const, scopeId: `artist:${input.artistId}` };
    if (Object.keys(change.set).length)
      await repository.setFields(node, change.set, { actor: input.actorUserId });
    for (const field of change.reset) await repository.resetField(node, field, input.actorUserId);
    await authority(trx, runtime, input.actorUserId, true);
    const after = await artistView(trx, runtime, input);
    if (after.status !== "ready" || !after.access.canEdit) {
      await authority(trx, runtime, input.actorUserId, true);
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.artist_quality_settings_changed_while_b74d203193"),
        409
      );
    }
    event = await new EventLog(trx).append("music.artist-quality-policy.updated", {
      resourceRef: `artist:${input.artistId}`,
      correlationId: input.correlationId,
      payload: {
        actorUserId: input.actorUserId,
        artistId: input.artistId,
        reviewedRevision: before.revision,
        revision: after.revision,
        set: change.set,
        reset: change.reset,
      },
    });
    await authority(trx, runtime, input.actorUserId, true);
    return after;
  });
  if (event) {
    try {
      await runtime.events.publishCommitted(event);
    } catch {
      /* Committed policy/audit remain authoritative when live publication fails. */
    }
  }
  return result;
}
