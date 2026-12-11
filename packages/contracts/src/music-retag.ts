import { z } from "zod";

/** Profile-driven Music retagging (master TODO 277). */
const uuid = z.string().uuid();
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const label = z
  .string()
  .max(1000)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]*$/);
const derivationId = z.string().regex(/^flac-title-[a-f0-9]{64}$/);

export const musicRetagFields = [
  "title",
  "album",
  "discNumber",
  "trackNumber",
  "artist",
  "albumArtist",
  "date",
  "musicBrainzReleaseId",
  "musicBrainzRecordingId",
] as const;
export const musicRetagFieldSchema = z.enum(musicRetagFields);
export type MusicRetagField = z.infer<typeof musicRetagFieldSchema>;
/** Fields the pinned writers can set; every other tag (ReplayGain, ratings, artwork) is retained. */
export const musicRetagWriterFields = {
  flac: musicRetagFields,
  mp3: ["title", "album", "discNumber", "trackNumber", "albumArtist"] as const,
} as const;

export const musicTaggingProfileSchema = z
  .object({
    version: z.literal(1),
    fields: z
      .array(musicRetagFieldSchema)
      .min(1)
      .max(musicRetagFields.length)
      .refine((fields) => new Set(fields).size === fields.length, "Fields must be unique"),
    /** overwrite-managed: canonical value replaces a differing tag; fill-missing: only absent tags. */
    policy: z.enum(["overwrite-managed", "fill-missing"]),
    /** The reviewed writers never touch picture blocks/frames or ReplayGain comments. */
    artwork: z.literal("preserve"),
    replayGain: z.literal("preserve"),
  })
  .strict();
export type MusicTaggingProfile = z.infer<typeof musicTaggingProfileSchema>;

export const musicTaggingProfileViewSchema = z
  .object({
    profile: musicTaggingProfileSchema,
    revision,
    isDefault: z.boolean(),
    writerFields: z
      .object({
        flac: z.array(musicRetagFieldSchema),
        mp3: z.array(musicRetagFieldSchema),
      })
      .strict(),
  })
  .strict();
export const musicTaggingProfileSaveSchema = z
  .object({ expectedRevision: revision, profile: musicTaggingProfileSchema })
  .strict();

export const musicRetagProvenanceSchema = z
  .object({
    source: z.enum(["musicbrainz", "provider", "manual", "catalog"]),
    provider: label.nullable(),
    reference: label.nullable(),
    locked: z.boolean(),
    fetchedAt: z.string().max(40).nullable(),
  })
  .strict();
export type MusicRetagProvenance = z.infer<typeof musicRetagProvenanceSchema>;

export const musicRetagFieldPlanSchema = z
  .object({
    field: musicRetagFieldSchema,
    managed: z.boolean(),
    current: label.nullable(),
    proposed: label.nullable(),
    action: z.enum(["write", "keep", "skip", "unmanaged"]),
    reason: label.nullable(),
    provenance: musicRetagProvenanceSchema.nullable(),
  })
  .strict();
export type MusicRetagFieldPlan = z.infer<typeof musicRetagFieldPlanSchema>;

export const musicRetagTrackPreviewSchema = z
  .object({
    editionId: uuid,
    trackId: uuid,
    fileId: uuid,
    discNumber: z.number().int().min(1).max(1000),
    trackNumber: z.number().int().min(1).max(10000),
    title: label,
    fileName: label,
    mode: z.enum(["tags", "mp3-tags"]).nullable(),
    status: z.enum(["ready", "held", "current"]),
    reason: label.nullable(),
    expectedRevision: revision.nullable(),
    token: revision.nullable(),
    fieldsDigest: revision.nullable(),
    fields: z.array(musicRetagFieldPlanSchema).max(musicRetagFields.length),
    operation: z.object({ derivationId: label, phase: label }).strict().nullable(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      (value.status === "ready") !==
        (value.token !== null && value.fieldsDigest !== null && value.reason === null) ||
      (value.status !== "ready" && !value.reason)
    )
      context.addIssue({ code: "custom", message: "Retag preview status is inconsistent" });
  });
export type MusicRetagTrackPreview = z.infer<typeof musicRetagTrackPreviewSchema>;

export const musicRetagPreviewSchema = z
  .object({
    albumId: uuid,
    profile: musicTaggingProfileSchema,
    profileRevision: revision,
    tracks: z.array(musicRetagTrackPreviewSchema).max(500),
    truncated: z.boolean(),
    originalRetained: z.literal(true),
  })
  .strict();
export type MusicRetagPreview = z.infer<typeof musicRetagPreviewSchema>;

export const musicRetagApplyItemSchema = z
  .object({
    editionId: uuid,
    trackId: uuid,
    fileId: uuid,
    expectedRevision: revision,
    token: revision,
    fieldsDigest: revision,
  })
  .strict();
export const musicRetagApplySchema = z
  .object({
    profileRevision: revision,
    items: z
      .array(musicRetagApplyItemSchema)
      .min(1)
      .max(100)
      .refine(
        (items) => new Set(items.map((item) => item.fileId)).size === items.length,
        "Each file may be reviewed once"
      ),
  })
  .strict();
export type MusicRetagApply = z.infer<typeof musicRetagApplySchema>;

export const musicRetagApplyResultSchema = z
  .object({
    albumId: uuid,
    results: z
      .array(
        z
          .object({
            trackId: uuid,
            fileId: uuid,
            status: z.enum(["queued", "reused", "refused"]),
            jobId: uuid.nullable(),
            derivationId: derivationId.nullable(),
            reason: label.nullable(),
          })
          .strict()
      )
      .max(100),
  })
  .strict();
export type MusicRetagApplyResult = z.infer<typeof musicRetagApplyResultSchema>;
