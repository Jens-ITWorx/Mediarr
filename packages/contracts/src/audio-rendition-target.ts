import { z } from "zod";
import { audioCodecQualityTier } from "./audio-quality.js";

/** An explicit technical goal, never inferred from historical minimum-tier policy. */
export const AudioRenditionTargetSchema = z
  .object({
    version: z.literal(1),
    tier: z.enum(["lossless", "lossy"]),
    codec: z
      .string()
      .max(64)
      .refine(
        (codec) => codec === codec.toLowerCase() && audioCodecQualityTier(codec) !== "unknown"
      )
      .optional(),
  })
  .strict()
  .refine((target) => !target.codec || audioCodecQualityTier(target.codec) === target.tier, {
    message: "Audio target codec must agree with its rendition tier",
  });
export type AudioRenditionTarget = z.infer<typeof AudioRenditionTargetSchema>;
type TargetStatus = "matches" | "mismatch" | "unknown";

// Only unambiguous codec-bearing suffixes can support this search claim. Containers
// (including M4A, WAV, OGG and hybrid WavPack) still require actual stream evidence.
const claimedCodecs: ReadonlyMap<string, string> = new Map([
  ["flac", "flac"],
  ["mp3", "mp3"],
  ["aac", "aac"],
  ["opus", "opus"],
  ["alac", "alac"],
  ["ape", "ape"],
]);

function assess(
  target: unknown,
  evidence: readonly unknown[],
  limit: number,
  codec: (value: unknown) => string | null
): TargetStatus {
  const parsed = AudioRenditionTargetSchema.safeParse(target);
  if (!parsed.success || !Array.isArray(evidence) || evidence.length > limit) return "unknown";
  if (!evidence.length) return "mismatch";
  let mismatch = false,
    unknown = false;
  for (const value of evidence) {
    const name = codec(value);
    const tier = audioCodecQualityTier(name);
    if (!name || tier === "unknown") {
      unknown = true;
      continue;
    }
    if (tier !== parsed.data.tier || (parsed.data.codec && name !== parsed.data.codec))
      mismatch = true;
  }
  return unknown ? "unknown" : mismatch ? "mismatch" : "matches";
}

/** Matching claims only; this result cannot certify codecs, fulfill slots or authorize effects. */
export function audioRenditionClaim(
  target: unknown,
  extensions: readonly unknown[]
): { stage: "claim"; status: TargetStatus } {
  return {
    stage: "claim",
    status: assess(target, extensions, 10_000, (value) =>
      typeof value === "string" ? (claimedCodecs.get(value.toLowerCase()) ?? null) : null
    ),
  };
}

/** Explicit codec-name claims remain claims, including PCM/Vorbis; container suffixes stay separate. */
export function audioRenditionCodecClaim(
  target: unknown,
  codecs: readonly unknown[]
): { stage: "claim"; status: TargetStatus } {
  return {
    stage: "claim",
    status: assess(target, codecs, 10_000, (value) =>
      typeof value === "string" ? value.toLowerCase() : null
    ),
  };
}

/** Every actual audio stream must meet the exact goal, including a lossy goal. */
export function audioRenditionObservation(
  target: unknown,
  codecs: readonly unknown[]
): { stage: "observed"; status: TargetStatus } {
  return {
    stage: "observed",
    status: assess(target, codecs, 256, (value) =>
      typeof value === "string" ? value.toLowerCase() : null
    ),
  };
}
