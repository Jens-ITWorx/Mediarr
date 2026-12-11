import { z } from "zod";

const uuid = z.string().uuid();
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const label = z
  .string()
  .max(1000)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]*$/);
const fileName = label
  .min(1)
  .max(255)
  .regex(/^[^/\\]+$/);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const derivationId = z.string().regex(/^flac-title-[a-f0-9]{64}$/);
const target = z.object({ albumId: uuid, editionId: uuid, trackId: uuid, fileId: uuid });
const tagValues = z
  .object({
    title: label.nullable(),
    album: label.nullable(),
    discNumber: integer.min(1).max(1000).nullable(),
    trackNumber: integer.min(1).max(10000).nullable(),
    albumArtist: label.nullable().optional(),
  })
  .strict();

export const musicTitleCopyPreviewSchema = target
  .extend({
    status: z.enum(["ready", "held"]),
    mode: z.enum(["tags", "mp3-tags"]).optional(),
    tags: z.object({ current: tagValues, proposed: tagValues }).strict().optional(),
    reason: label.nullable(),
    expectedRevision: revision,
    token: revision.nullable(),
    derivationId: derivationId.nullable(),
    originalFileName: fileName,
    proposedFileName: fileName.nullable(),
    currentTitle: label.nullable(),
    proposedTitle: label.nullable(),
    sizeBytes: integer.nullable(),
    additionalBytes: integer.nullable(),
    originalRetained: z.literal(true),
    audio: z
      .object({
        sampleRate: integer.positive(),
        channels: integer.positive(),
        bitsPerSample: integer.positive().nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      (value.mode !== undefined) !== (value.tags !== undefined) ||
      (value.mode !== "mp3-tags" && value.audio?.bitsPerSample === null) ||
      (value.mode === "mp3-tags" &&
        (!value.originalFileName.toLowerCase().endsWith(".mp3") ||
          (value.proposedFileName !== null &&
            !value.proposedFileName.toLowerCase().endsWith(".mp3")))) ||
      (value.tags &&
        (value.tags.current.title !== value.currentTitle ||
          value.tags.proposed.title !== value.proposedTitle ||
          (value.status === "ready" &&
            (!value.tags.proposed.album ||
              value.tags.proposed.discNumber === null ||
              value.tags.proposed.trackNumber === null))))
    )
      context.addIssue({ code: "custom", message: "Incomplete tag-copy review" });
    if (
      value.status === "ready" &&
      (value.reason !== null ||
        value.token === null ||
        value.derivationId !== `flac-title-${value.token}` ||
        value.proposedFileName === null ||
        !value.proposedTitle ||
        value.sizeBytes === null ||
        value.additionalBytes !== value.sizeBytes ||
        value.audio === null)
    )
      context.addIssue({ code: "custom", message: "Incomplete title-copy review" });
    if (
      value.status === "held" &&
      (!value.reason || value.token !== null || value.derivationId !== null)
    )
      context.addIssue({
        code: "custom",
        message: "Held title-copy review cannot authorize Apply",
      });
  });
export const musicTitleCopyApplySchema = z
  .object({
    expectedRevision: revision,
    token: revision,
    mode: z.enum(["tags", "mp3-tags"]).optional(),
  })
  .strict();
export const musicTitleCopyAckSchema = target
  .extend({
    derivationId,
    mode: z.enum(["tags", "mp3-tags"]).optional(),
    jobId: uuid,
    status: z.literal("queued"),
    disposition: z.enum(["queued", "reused"]),
  })
  .strict();
export const musicTitleCopyRecoverySchema = z.object({ derivationId }).strict();
export type MusicTitleCopyPreview = z.infer<typeof musicTitleCopyPreviewSchema>;

export const musicTitleCopyRetirementApplySchema = z
  .object({
    derivationId,
    expectedRevision: revision,
    revision: integer,
    token: revision,
  })
  .strict();
export const musicTitleCopyRetirementPreviewSchema = target
  .extend({
    derivationId,
    expectedRevision: revision,
    revision: integer,
    status: z.enum(["ready", "held"]),
    reason: label.nullable(),
    token: revision.nullable(),
    originalFileName: fileName,
    originalRetained: z.literal(true),
    retainsWorkingCopy: z.boolean(),
    workingCopyFileName: fileName.nullable(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      (value.status === "ready" && (value.reason !== null || value.token === null)) ||
      (value.status === "held" && (!value.reason || value.token !== null)) ||
      value.retainsWorkingCopy !== (value.workingCopyFileName !== null)
    )
      context.addIssue({
        code: "custom",
        message: "Incomplete interrupted-copy retirement review",
      });
  });
export type MusicTitleCopyRetirementPreview = z.infer<typeof musicTitleCopyRetirementPreviewSchema>;
