import { z } from "zod";
import { audioCodecQualityTier } from "./audio-quality.js";
import { AudioRenditionTargetSchema, type AudioRenditionTarget } from "./audio-rendition-target.js";

/**
 * Ledger #279 — automatic better-quality detection for Music rendition slots.
 *
 * A rendition slot's quality goal is its explicit `audioTarget` (tier, optional codec) plus an
 * optional `upgradeCutoff` on the profile slot (minimum bit depth / sample rate for lossless,
 * minimum bitrate for lossy). A track file is evaluated ONLY from recorded, current audio-analysis
 * evidence (`musicAudioInspection`); a file without it is `unknown`, never guessed into an upgrade.
 * The verdict is advisory review work: it feeds Wanted (cutoff unmet) and the reviewed upgrade
 * replacement, and never authorizes a file effect on its own.
 */
export const musicRenditionUpgradeCutoffSchema = z
  .object({
    /** lossless slots: e.g. 24 for hi-res; a 16-bit file is then below the cutoff */
    minBitsPerSample: z.number().int().min(8).max(64).optional(),
    /** lossless slots: e.g. 96000 */
    minSampleRateHz: z.number().int().min(8000).max(768_000).optional(),
    /** lossy slots: e.g. 256 (kbps) */
    minBitrateKbps: z.number().int().min(32).max(4000).optional(),
  })
  .strict();
export type MusicRenditionUpgradeCutoff = z.infer<typeof musicRenditionUpgradeCutoffSchema>;

export const MUSIC_RENDITION_QUALITY_STATUSES = [
  "meets",
  "upgrade_wanted",
  "off_target",
  "unknown",
] as const;
export type MusicRenditionQualityStatus = (typeof MUSIC_RENDITION_QUALITY_STATUSES)[number];

export interface MusicRenditionTechnicalEvidence {
  codec: string;
  bitrate: number | null;
  sampleRate: number | null;
  bitsPerSample: number | null;
}

export interface MusicRenditionQualityVerdict {
  status: MusicRenditionQualityStatus;
  reasons: string[];
}

/**
 * Pure verdict for one track file. `evidence` is null when no current analysis is recorded (or it
 * is stale/invalid); that is `unknown`. Statuses:
 * - `upgrade_wanted`: the file is below the slot goal (lossy in a lossless slot, or below an
 *   explicit cutoff);
 * - `off_target`: a lossless file in a lossy slot, or the same tier in another codec (ALAC in a
 *   FLAC slot) — a format change, not an upgrade; shown for review only;
 * - `meets`: tier, codec and every configured cutoff are satisfied.
 */
export function evaluateMusicRenditionQuality(
  rawTarget: unknown,
  rawCutoff: unknown,
  evidence: MusicRenditionTechnicalEvidence | null
): MusicRenditionQualityVerdict {
  const target = AudioRenditionTargetSchema.safeParse(rawTarget);
  if (!target.success)
    return { status: "unknown", reasons: ["The slot's audio target requires review."] };
  const cutoff =
    rawCutoff === undefined || rawCutoff === null
      ? { success: true as const, data: {} as MusicRenditionUpgradeCutoff }
      : musicRenditionUpgradeCutoffSchema.safeParse(rawCutoff);
  if (!cutoff.success)
    return { status: "unknown", reasons: ["The slot's upgrade cutoff requires review."] };
  if (!evidence) return { status: "unknown", reasons: ["Analyze the audio to evaluate quality."] };
  const goal: AudioRenditionTarget = target.data;
  const codec = evidence.codec.toLowerCase();
  const tier = audioCodecQualityTier(codec);
  if (tier === "unknown")
    return { status: "unknown", reasons: [`Codec ${codec} has no known quality tier.`] };
  if (goal.tier === "lossless" && tier === "lossy")
    return {
      status: "upgrade_wanted",
      reasons: [`Lossy ${codec} in a lossless slot.`],
    };
  if (goal.tier === "lossy" && tier === "lossless")
    return {
      status: "off_target",
      reasons: [`Lossless ${codec} in a lossy slot; not an upgrade.`],
    };
  // same tier, another codec (ALAC in a FLAC slot, AAC in an MP3 slot): a pure format change
  // is not a quality upgrade, so it is shown for review and never marked upgrade-wanted
  if (goal.codec && codec !== goal.codec)
    return {
      status: "off_target",
      reasons: [`${codec} in a ${goal.codec} slot; a format change is not an upgrade.`],
    };
  const reasons: string[] = [];
  let unknown = false;
  if (goal.tier === "lossless") {
    const { minBitsPerSample, minSampleRateHz } = cutoff.data;
    if (minBitsPerSample !== undefined) {
      if (evidence.bitsPerSample === null) unknown = true;
      else if (evidence.bitsPerSample < minBitsPerSample)
        reasons.push(`${evidence.bitsPerSample}-bit, below the ${minBitsPerSample}-bit cutoff.`);
    }
    if (minSampleRateHz !== undefined) {
      if (evidence.sampleRate === null) unknown = true;
      else if (evidence.sampleRate < minSampleRateHz)
        reasons.push(
          `${evidence.sampleRate / 1000} kHz, below the ${minSampleRateHz / 1000} kHz cutoff.`
        );
    }
  } else if (cutoff.data.minBitrateKbps !== undefined) {
    if (evidence.bitrate === null) unknown = true;
    else if (evidence.bitrate < cutoff.data.minBitrateKbps * 1000)
      reasons.push(
        `${Math.round(evidence.bitrate / 1000)} kbps, below the ${cutoff.data.minBitrateKbps} kbps cutoff.`
      );
  }
  if (reasons.length) return { status: "upgrade_wanted", reasons };
  if (unknown)
    return {
      status: "unknown",
      reasons: ["The analysis does not record a value the cutoff needs; analyze again."],
    };
  return { status: "meets", reasons: [] };
}

const uuid = z.string().uuid();
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const label = z
  .string()
  .min(1)
  .max(1000)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]+$/);

export const musicRenditionSlotTrackSchema = z
  .object({
    trackId: uuid,
    disc: z.number().int().min(1).max(2_147_483_647),
    number: z.number().int().min(1).max(2_147_483_647),
    title: label.nullable(),
    state: z.enum(["unmapped", "registered", "recorded_missing", "needs_review"]),
    file: z
      .object({
        id: uuid,
        fileName: z.string().min(1).max(1024).nullable(),
        sizeBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
        /** null when the file cannot be reviewed for removal right now (see `blocked`) */
        revision: revision.nullable(),
        blocked: z.string().max(500).nullable(),
        technical: z
          .object({
            codec: z.string().min(1).max(128),
            bitrate: z.number().int().nullable(),
            sampleRate: z.number().int().nullable(),
            bitsPerSample: z.number().int().nullable(),
          })
          .strict()
          .nullable(),
      })
      .strict()
      .nullable(),
    quality: z
      .object({
        status: z.enum(MUSIC_RENDITION_QUALITY_STATUSES),
        reasons: z.array(z.string().max(300)).max(8),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type MusicRenditionSlotTrack = z.infer<typeof musicRenditionSlotTrackSchema>;

export const musicRenditionSlotReviewSchema = z
  .object({
    version: z.literal(1),
    albumId: uuid,
    editionId: uuid,
    representationId: uuid,
    slotKey: z.string().min(1).max(32),
    slotLabel: z.string().min(1).max(64).nullable(),
    audioTarget: AudioRenditionTargetSchema.nullable(),
    upgradeCutoff: musicRenditionUpgradeCutoffSchema.nullable(),
    summary: z
      .object({
        tracks: z.number().int().min(0),
        registered: z.number().int().min(0),
        unmapped: z.number().int().min(0),
        meets: z.number().int().min(0),
        upgradeWanted: z.number().int().min(0),
        offTarget: z.number().int().min(0),
        unknown: z.number().int().min(0),
      })
      .strict(),
    /** "upgrade_wanted" when any registered track is below the slot goal */
    slotStatus: z.enum(["meets", "upgrade_wanted", "unknown", "empty"]),
    access: z.object({ canManage: z.boolean(), reason: z.string().max(500).nullable() }).strict(),
    tracks: z.array(musicRenditionSlotTrackSchema).max(10_000),
  })
  .strict();
export type MusicRenditionSlotReview = z.infer<typeof musicRenditionSlotReviewSchema>;

export const musicRenditionSlotReplaceSchema = z
  .object({
    /** "upgrade" requires every track to be upgrade-wanted under current evidence */
    purpose: z.enum(["replace", "upgrade"]),
    files: z
      .array(z.object({ trackId: uuid, fileId: uuid, expectedRevision: revision }).strict())
      .min(1)
      .max(500),
  })
  .strict();
export type MusicRenditionSlotReplace = z.infer<typeof musicRenditionSlotReplaceSchema>;
