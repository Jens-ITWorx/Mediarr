import { z } from "zod";
import { AudioRenditionTargetSchema } from "./audio-rendition-target.js";

export const musicRenditionTrackCountsSchema = z
  .object({
    total: z.number().int().min(1).max(10_000),
    registered: z.number().int().min(0).max(10_000),
    unmapped: z.number().int().min(0).max(10_000),
    registeredMissing: z.number().int().min(0).max(10_000),
  })
  .strict()
  .refine(
    (counts) =>
      counts.registered + counts.unmapped === counts.total &&
      counts.registeredMissing <= counts.registered
  );

export const musicRenditionJobStateSchema = z
  .object({
    id: z.string().uuid(),
    status: z.enum([
      "queued",
      "running",
      "cancelling",
      "succeeded",
      "failed",
      "cancelled",
      "needs_review",
    ]),
    outcome: z
      .enum([
        "fulfilled",
        "partial",
        "no-winner",
        "degraded",
        "unconfigured",
        "failed",
        "blocked",
        "suppressed",
      ])
      .nullable(),
    fulfilledTracks: z.number().int().min(0).max(10_000).nullable(),
  })
  .strict()
  .refine((job) =>
    job.status === "succeeded"
      ? job.outcome !== null &&
        (job.outcome === "suppressed" ? job.fulfilledTracks === null : job.fulfilledTracks !== null)
      : job.outcome === null && job.fulfilledTracks === null
  );

const musicQualitySourceSchema = z.enum([
  "default",
  "global",
  "domain",
  "library",
  "source",
  "entity",
  "edition",
  "representation",
]);
export const musicRenditionQualityViewSchema = z
  .object({
    requireComplete: z.object({ value: z.boolean(), source: musicQualitySourceSchema }).strict(),
    minFormatTier: z
      .object({ value: z.enum(["lossless", "lossy"]), source: musicQualitySourceSchema })
      .strict(),
    renditionTarget: z
      .object({ value: AudioRenditionTargetSchema, source: musicQualitySourceSchema })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (quality) =>
      quality.minFormatTier.value !== "lossless" || quality.renditionTarget?.value.tier !== "lossy"
  );

export const musicRepresentationReadinessSchema = z
  .object({
    version: z.literal(1),
    albumId: z.string().uuid(),
    editionId: z.string().uuid().nullable(),
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    status: z.enum(["unconfigured", "prepared", "needs_review"]),
    canActivate: z.literal(false),
    reason: z.enum([
      "consumers_pending",
      "configuration_invalid",
      "edition_unavailable",
      "policy_invalid",
      "limit_exceeded",
    ]),
    slots: z
      .array(
        z
          .object({
            id: z.string().uuid(),
            key: z.string().min(1).max(32).nullable(),
            status: z.enum(["prepared", "needs_review"]),
            canAcquire: z.literal(false),
            tracks: musicRenditionTrackCountsSchema.optional(),
            latestJob: musicRenditionJobStateSchema.optional(),
            quality: musicRenditionQualityViewSchema.optional(),
            reason: z.enum([
              "consumers_pending",
              "configuration_invalid",
              "policy_conflict",
              "edition_changed",
            ]),
            target: AudioRenditionTargetSchema.nullable(),
            root: z
              .object({ id: z.string().uuid(), label: z.string().min(1).max(64) })
              .strict()
              .nullable(),
            profile: z
              .object({ id: z.string().uuid(), name: z.string().min(1).max(80) })
              .strict()
              .nullable(),
          })
          .strict()
          .refine(
            (slot) =>
              !slot.quality ||
              (slot.target !== null &&
                slot.root !== null &&
                slot.profile !== null &&
                ["consumers_pending", "policy_conflict"].includes(slot.reason))
          )
      )
      .max(64),
  })
  .strict();
export type MusicRepresentationReadiness = z.infer<typeof musicRepresentationReadinessSchema>;
