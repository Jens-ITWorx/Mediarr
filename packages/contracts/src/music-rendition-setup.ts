import { z } from "zod";
import { AudioRenditionTargetSchema } from "./audio-rendition-target.js";

export const musicRenditionSetupQuerySchema = z
  .object({ editionId: z.string().uuid(), profileId: z.string().uuid() })
  .strict();
export const musicRenditionSetupInputSchema = musicRenditionSetupQuerySchema
  .extend({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();
const provenance = z
  .object({
    scopeType: z.string().min(1).max(32),
    scopeId: z.string().max(256).nullable(),
    assignmentId: z.string().uuid().optional(),
    version: z.number().int().min(1).optional(),
  })
  .strict();
export const musicRenditionSetupPreviewSchema = z
  .object({
    version: z.literal(1),
    albumId: z.string().uuid(),
    editionId: z.string().uuid(),
    profile: z.object({ id: z.string().uuid(), name: z.string().min(1).max(80) }).strict(),
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    canActivate: z.literal(false),
    access: z.object({ canPrepare: z.boolean(), reason: z.string().max(500).nullable() }).strict(),
    slots: z
      .array(
        z
          .object({
            key: z.string().min(1).max(32),
            label: z.string().min(1).max(64),
            required: z.boolean(),
            clientTag: z.string().min(1).max(32).nullable(),
            target: AudioRenditionTargetSchema,
            root: z.object({ id: z.string().uuid(), label: z.string().min(1).max(64) }).strict(),
            policy: z
              .object({
                requireComplete: z.boolean(),
                minFormatTier: z.enum(["lossless", "lossy"]),
                ignoredPeers: z.array(z.string().max(256)).max(128),
                preferredPeers: z.array(z.string().max(256)).max(128),
                renditionTarget: AudioRenditionTargetSchema.optional(),
              })
              .strict(),
            provenance: z
              .object({
                requireComplete: provenance,
                minFormatTier: provenance,
                ignoredPeers: provenance,
                preferredPeers: provenance,
                renditionTarget: provenance.optional(),
              })
              .strict(),
          })
          .strict()
      )
      .min(1)
      .max(64),
  })
  .strict();
export type MusicRenditionSetupPreview = z.infer<typeof musicRenditionSetupPreviewSchema>;

export const musicPreparationUndoInputSchema = z
  .object({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) })
  .strict();
export const musicPreparationUndoPreviewSchema = z
  .object({
    version: z.literal(1),
    albumId: z.string().uuid(),
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    canActivate: z.literal(false),
    slots: z
      .array(
        z
          .object({
            id: z.string().uuid(),
            editionId: z.string().uuid(),
            key: z.string().min(1).max(32),
          })
          .strict()
      )
      .min(1)
      .max(64),
    access: z.object({ canUndo: z.boolean(), reason: z.string().max(500).nullable() }).strict(),
  })
  .strict();
export type MusicPreparationUndoPreview = z.infer<typeof musicPreparationUndoPreviewSchema>;
