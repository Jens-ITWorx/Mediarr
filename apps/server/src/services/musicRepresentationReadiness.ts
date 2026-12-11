import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import {
  AppError,
  ErrorCode,
  AudioRenditionTargetSchema,
  musicRepresentationReadinessSchema,
  musicRenditionQualityViewSchema,
  type MusicRepresentationReadiness,
} from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, type Db } from "@mediarr/database";
import {
  captureMusicImportBinding,
  readMusicRenditionQualityPolicy,
  MusicQualityPolicyError,
  readMusicRenditionTrackState,
} from "@mediarr/soulseek";
import { readMusicRenditionJobState } from "./musicRenditionJobState.js";

const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => !!s.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(s));
const profileSlots = z
  .array(
    z
      .object({
        key: text(32),
        label: text(64),
        qualityProfileId: z.string().uuid().nullable(),
        rootFolderId: z.string().uuid().nullable(),
        clientTag: text(32).nullable(),
        required: z.boolean(),
        audioTarget: AudioRenditionTargetSchema.optional(),
      })
      .passthrough()
  )
  .min(1)
  .max(64)
  .refine((slots) => {
    const aliases = new Set<string>();
    for (const slot of slots) {
      for (const alias of new Set([
        slot.key.toLowerCase(),
        (slot.clientTag ?? slot.key).toLowerCase(),
      ])) {
        if (aliases.has(alias)) return false;
        aliases.add(alias);
      }
    }
    return true;
  });
const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Configuration snapshot only: never a transfer binding, presence claim or effect authority. */
export async function readMusicRepresentationReadiness(
  db: Db,
  albumId: string
): Promise<MusicRepresentationReadiness> {
  if (db.isTransaction) {
    if (!(await hasConsistentReadIsolation(db)))
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.music_readiness_requires_a_consistent_7d6c77a31c"),
        409
      );
    return read(db, albumId);
  }
  const trx = db.transaction();
  return (isPostgresDb(db) ? trx.setIsolationLevel("repeatable read") : trx).execute((t) =>
    read(t, albumId)
  );
}

async function read(db: Db, albumId: string): Promise<MusicRepresentationReadiness> {
  const album = await db
    .selectFrom("album_groups")
    .select("identity_id")
    .where("identity_id", "=", albumId)
    .executeTakeFirst();
  if (!album) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_album_not_found_d6403c7984"), 404);
  const rows = await db
    .selectFrom("music_representations")
    .innerJoin("album_editions", "album_editions.id", "music_representations.edition_id")
    .selectAll("music_representations")
    .where("album_editions.album_group_identity_id", "=", albumId)
    .orderBy("music_representations.id")
    .limit(65)
    .execute();
  const evidence: unknown[] = [rows];
  const view: Omit<MusicRepresentationReadiness, "revision"> = {
    version: 1,
    albumId,
    editionId: null,
    status: rows.length ? "needs_review" : "unconfigured",
    canActivate: false,
    reason: "consumers_pending",
    slots: [],
  };
  const trackCounts = new Map<
    string,
    Awaited<ReturnType<typeof readMusicRenditionTrackState>>["counts"]
  >();
  const jobs = new Map<
    string,
    NonNullable<MusicRepresentationReadiness["slots"][number]["latestJob"]>
  >();
  const qualityViews = new Map<
    string,
    NonNullable<MusicRepresentationReadiness["slots"][number]["quality"]>
  >();
  const finish = () =>
    musicRepresentationReadinessSchema.parse({
      ...view,
      revision: hash({ view, evidence }),
      slots: view.slots.map((slot) => ({
        ...slot,
        ...(trackCounts.has(slot.id) ? { tracks: trackCounts.get(slot.id) } : {}),
        ...(jobs.has(slot.id) ? { latestJob: jobs.get(slot.id) } : {}),
        ...(qualityViews.has(slot.id) ? { quality: qualityViews.get(slot.id) } : {}),
      })),
    });
  if (!rows.length) return finish();
  if (rows.length > 64) {
    view.reason = "limit_exceeded";
    return finish();
  }
  if (rows.some((row) => !z.string().uuid().safeParse(row.id).success)) {
    view.reason = "configuration_invalid";
    return finish();
  }
  let binding;
  try {
    binding = await captureMusicImportBinding(db, albumId);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !/^Music import (edition|requires|track positions|identity evidence|artist unavailable)/.test(
        error.message
      )
    )
      throw error;
    view.reason = "edition_unavailable";
    return finish();
  }
  view.editionId = binding.editionId;
  evidence.push(binding);
  let invalidPolicy = false;
  for (const row of rows) {
    const profile = await db
      .selectFrom("representation_profiles")
      .selectAll()
      .where("id", "=", row.profile_id)
      .executeTakeFirst();
    const root = await db
      .selectFrom("root_folders")
      .selectAll()
      .where("id", "=", row.root_folder_id)
      .executeTakeFirst();
    evidence.push({ profile, root });
    const item: MusicRepresentationReadiness["slots"][number] = {
      id: row.id,
      key: text(32).safeParse(row.slot_key).success ? row.slot_key : null,
      status: "needs_review",
      canAcquire: false,
      reason: "configuration_invalid",
      target: null,
      root: null,
      profile: null,
    };
    view.slots.push(item);
    const job = await readMusicRenditionJobState(
      db,
      {
        albumIdentityId: albumId,
        editionId: row.edition_id,
        representationId: row.id,
      },
      binding.tracks.length
    );
    if (job)
      jobs.set(
        row.id,
        row.edition_id === binding.editionId
          ? job
          : {
              id: job.id,
              status: "needs_review",
              outcome: null,
              fulfilledTracks: null,
            }
      );
    if (row.edition_id !== binding.editionId) {
      item.reason = "edition_changed";
      continue;
    }
    if (
      row.status !== "prepared" ||
      !/^[a-f0-9]{64}$/.test(row.configuration_revision) ||
      !profile ||
      profile.domain !== "music" ||
      profile.slots.length > 65_536 ||
      !root ||
      root.domain !== "music" ||
      !text(8192).safeParse(root.path).success ||
      (!path.posix.isAbsolute(root.path) && !path.win32.isAbsolute(root.path)) ||
      root.path.split(/[\\/]/).includes("..") ||
      !text(64).safeParse(root.label).success ||
      !text(80).safeParse(profile.name).success ||
      row.audio_target.length > 1024
    )
      continue;
    let target, slots;
    try {
      target = AudioRenditionTargetSchema.safeParse(JSON.parse(row.audio_target));
      slots = profileSlots.safeParse(JSON.parse(profile.slots));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      continue;
    }
    if (!target.success || !slots.success) continue;
    const slot = slots.data.find((s) => s.key === row.slot_key);
    if (
      !slot ||
      slot.qualityProfileId !== null ||
      slot.rootFolderId !== root.id ||
      !slot.audioTarget ||
      !same(slot.audioTarget, target.data)
    )
      continue;
    item.target = target.data;
    item.root = { id: root.id, label: root.label };
    item.profile = { id: profile.id, name: profile.name };
    let quality;
    try {
      quality = await readMusicRenditionQualityPolicy(db, binding, row.id, root.id);
    } catch (error) {
      if (!(error instanceof MusicQualityPolicyError)) throw error;
      invalidPolicy = true;
      item.reason = "policy_conflict";
      evidence.push({ representationId: row.id, invalidPolicy: true });
      continue;
    }
    evidence.push(quality);
    // Project only public values/scopes after the existing configuration revision is hashed.
    const publicQuality = {
      requireComplete: {
        value: quality.policy.requireComplete,
        source: quality.provenance.requireComplete.scopeType,
      },
      minFormatTier: {
        value: quality.policy.minFormatTier,
        source: quality.provenance.minFormatTier.scopeType,
      },
      ...(quality.policy.renditionTarget && quality.provenance.renditionTarget
        ? {
            renditionTarget: {
              value: quality.policy.renditionTarget,
              source: quality.provenance.renditionTarget.scopeType,
            },
          }
        : {}),
    };
    const parsedQuality = musicRenditionQualityViewSchema.parse(publicQuality);
    qualityViews.set(row.id, parsedQuality);
    if (
      (target.data.tier === "lossy" && quality.policy.minFormatTier === "lossless") ||
      (quality.policy.renditionTarget &&
        (quality.policy.renditionTarget.tier !== target.data.tier ||
          (quality.policy.renditionTarget.codec !== undefined &&
            quality.policy.renditionTarget.codec !== target.data.codec)))
    ) {
      item.reason = "policy_conflict";
      continue;
    }
    item.status = "prepared";
    item.reason = "consumers_pending";
    trackCounts.set(
      row.id,
      (
        await readMusicRenditionTrackState(db, {
          editionId: binding.editionId,
          representationId: row.id,
          tracks: binding.tracks,
        })
      ).counts
    );
  }
  view.status = view.slots.every((s) => s.status === "prepared") ? "prepared" : "needs_review";
  view.reason =
    view.status === "prepared"
      ? "consumers_pending"
      : invalidPolicy
        ? "policy_invalid"
        : "configuration_invalid";
  return finish();
}
