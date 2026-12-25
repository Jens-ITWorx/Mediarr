/** Shared structural request schemas. Domain authority remains server-owned. */
import { z } from "zod";

export const postConfigImportBodySchema = z.object({
  bundle: z.record(z.string(), z.unknown()),
  expectedPreviewDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});

export const postConfigImportPreviewBodySchema = z.object({
  bundle: z.record(z.string(), z.unknown()),
});

export const getMigrationReportsByIdParamsSchema = z.object({ id: z.string() });

export const postMigrationAonarrApplyBodySchema = z.object({ reportId: z.string().min(1) });

export const requestSchema_13d221558c = z.object({ sqlitePath: z.string().min(1) });

export const postMigrationProwlarrReconcileBodySchema = z.object({
  url: z.string().url(),
  apiKey: z.string().min(1).optional(),
});

export const postMigrationArrFilesReconcileBodySchema = z.object({
  app: z.enum(["radarr", "sonarr", "lidarr"]),
  url: z.string().url(),
  /** left out: the key kept with this source, or prepared on the server */
  apiKey: z.string().min(1).optional(),
  mode: z.enum(["preview", "apply"]).default("preview"),
  pathMappings: z
    .array(z.object({ from: z.string().min(1).max(1024), to: z.string().min(1).max(1024) }))
    .max(50)
    .default([]),
});

export const postMigrationArrApplyBodySchema = z
  .object({ reportId: z.string().min(1), apiKey: z.string().min(1).optional() })
  .strict();

export const requestSchema_de560187af = z
  .array(
    z
      .object({
        source: z
          .object({
            key: z.string().min(1).max(8192),
            app: z.enum(["radarr", "sonarr"]),
            location: z.string().url().max(4096),
            sourceId: z.number().int().positive().safe(),
            fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .strict(),
        target: z
          .object({
            id: z.string().min(1).max(128),
            revision: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .strict(),
      })
      .strict()
  )
  .max(128)
  .optional();

export const requestSchema_3a09295b5a = z.literal("native-reviewed").optional();

export const requestSchema_05cd5a9eb8 = z.string().min(1);

export const requestSchema_345f7a39ed = z.string().url();
