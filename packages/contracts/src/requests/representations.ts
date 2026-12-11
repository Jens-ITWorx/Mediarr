/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const lifecycleSchema = z.object({
  subtitlesEnabled: z.boolean().default(true),
  subtitleProfileId: z.string().nullable().default(null),
  publishToMediaServer: z.boolean().default(true),
  publishToTdarr: z.boolean().default(true),
  retention: z
    .object({
      mode: z.enum(["keep", "managed"]).default("keep"),
      minimumAgeDays: z.number().int().min(1).max(36500).default(30),
      gracePeriodDays: z.number().int().min(0).max(36500).default(0),
      requireWatched: z.boolean().default(false),
      requireStoragePressure: z.boolean().default(false),
    })
    .default({
      mode: "keep",
      minimumAgeDays: 30,
      gracePeriodDays: 0,
      requireWatched: false,
      requireStoragePressure: false,
    }),
});

export const putLibraryByKindByIdRepresentationProfileBodySchema = z.object({
  representationProfileId: z.string().uuid().nullable(),
  expectedRepresentationProfileUpdatedAt: z.string().min(1).max(64).optional(),
  expectedCurrentRepresentationProfileId: z.string().uuid().nullable().optional(),
});

export const putLibraryByKindByIdRepresentationProfileParamsSchema = z.object({
  kind: z.enum(["movie", "series"]),
  id: z.string(),
});

export const deleteRootFoldersByIdParamsSchema = z.object({ id: z.string() });

export const putRepresentationProfilesByIdBodySchema_cd94 = z.boolean().optional();

export const putRepresentationProfilesByIdBodySchema = z.string().min(1).max(80).optional();

export const postRepresentationProfilesBodySchema_9631 = z.boolean().default(false);

export const postRepresentationProfilesBodySchema_9eb8 = z.string().min(1);

export const postRepresentationProfilesBodySchema = z.string().min(1).max(80);

export const postRepresentationProfilesByIdRetentionByFileAssetIdParamsSchema = z.object({
  id: z.string().uuid(),
  fileAssetId: z.string().uuid(),
});

export const putRepresentationProfilesByIdRetentionByFileAssetIdHoldBodySchema = z
  .object({
    mode: z.enum(["protect", "postpone"]),
    until: z.string().datetime({ offset: true }).nullable().optional(),
    reason: z.string().trim().max(500).nullable().optional(),
  })
  .strict();

export const postRepresentationProfilesByIdRetentionBulkBodySchema = z
  .object({ fileAssetIds: z.array(z.string().uuid()).min(1).max(25) })
  .strict();

export const postRepresentationProfilesByIdRetentionBulkParamsSchema = z.object({
  id: z.string().uuid(),
});

export const getRootFoldersQuerySchema = z.object({ domain: z.string().optional() });

export const postRootFoldersBodySchema = z.object({
  domain: z.string().min(1),
  path: z.string().min(1),
  label: z.string().min(1).max(64),
});

export const requestSchema_bc39bbe4a2 = z.boolean().default(true);

export const requestSchema_6d6a3d3a5d = z.string().max(32).nullable().default(null);

export const requestSchema_502d1140c6 = z.string().nullable().default(null);

export const requestSchema_f27d8de8ef = z.string().min(1).max(64);

export const requestSchema_363ba0e433 = z.string().min(1).max(32);
