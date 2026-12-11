import { z } from "zod";

export const healthStatusSchema = z.enum(["healthy", "degraded", "unhealthy"]);
export type HealthStatus = z.infer<typeof healthStatusSchema>;

export const healthCheckSchema = z.object({
  name: z.string(),
  status: healthStatusSchema,
  message: z.string().optional(),
  durationMs: z.number(),
});

/** GET /api/v1/system/health */
export const healthResponseSchema = z.object({
  status: healthStatusSchema,
  checks: z.array(healthCheckSchema),
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;

/** GET /api/v1/system/version */
export const versionResponseSchema = z.object({
  version: z.string(),
  apiVersion: z.literal("v1"),
  /** SPDX license id — AGPL-3.0 §13 network-use notice supports source discoverability */
  license: z.string(),
  /** canonical source repository (AGPL Corresponding Source pointer) */
  source: z.string(),
  /**
   * Deployment provenance (P0A). `revision` is the full git commit SHA baked into the image at build
   * time, or the literal "unknown" when nothing recorded it — never a guess. `revisionSource` says
   * where the answer came from so an "unknown" is diagnosable instead of silent.
   */
  revision: z.string(),
  revisionSource: z.enum(["env", "build-file", "git", "unknown"]),
  /** ISO-8601 UTC instant the running image/bundle was built (null when not recorded) */
  buildTime: z.string().nullable(),
  /** ISO-8601 UTC instant this process started */
  startedAt: z.string(),
  uptimeSeconds: z.number().int().nonnegative(),
  runtime: z.object({
    node: z.string(),
    dbDriver: z.enum(["sqlite", "postgres"]),
    /** newest applied schema migration name */
    schemaVersion: z.string(),
    /** true when every migration this build ships is applied to the connected database */
    schemaCurrent: z.boolean(),
  }),
  /** ST105: backup freshness for the shell's health chip; absent on older servers. */
  backup: z
    .object({ newestAt: z.string().nullable(), stale: z.boolean(), drillFailed: z.boolean() })
    .optional(),
});
export type VersionResponse = z.infer<typeof versionResponseSchema>;
