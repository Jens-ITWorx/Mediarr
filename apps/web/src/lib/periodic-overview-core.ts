import { z } from "zod";
import { sessionResponseSchema } from "@mediarr/contracts";
export const PERIODIC_TAG = "mediarr-public-overviews-v1";
export const PERIODIC_CONFIG_KEY = "periodic-overview-config-v1";
export const PERIODIC_PREFIX = "periodic-overview-v1/";
export const PERIODIC_INTERVAL = 12 * 60 * 60_000;
export const PERIODIC_MAX_AGE = 24 * 60 * 60_000;
export const PERIODIC_MAX_BYTES = 1_048_576;
export const overviewScopeSchema = z
  .object({
    userId: z.string().trim().min(1).max(200),
    role: z.enum(["admin", "operator", "user"]),
    adult: z.literal(false),
  })
  .strict();
export type OverviewScope = z.infer<typeof overviewScopeSchema>;
export function publicOverviewScope(input: unknown, now = Date.now()): OverviewScope | null {
  const parsed = sessionResponseSchema.safeParse(input);
  if (!parsed.success) return null;
  const v = parsed.data;
  if (
    v.features?.adult === true ||
    v.mfaEnrollmentRequired ||
    (v.mfaRequired && (!v.mfaVerifiedAt || !Number.isFinite(Date.parse(v.mfaVerifiedAt)))) ||
    !Number.isFinite(Date.parse(v.expiresAt)) ||
    Date.parse(v.expiresAt) <= now
  )
    return null;
  const scope = overviewScopeSchema.safeParse({
    userId: v.user.id,
    role: v.user.role,
    adult: false,
  });
  return scope.success ? scope.data : null;
}
export function sameOverviewScope(
  a: OverviewScope | null | undefined,
  b: OverviewScope | null | undefined
): boolean {
  return (
    !!a &&
    !!b &&
    a.userId === b.userId &&
    a.role === b.role &&
    a.adult === false &&
    b.adult === false
  );
}
export function overviewRecordKey(scope: OverviewScope): string {
  return `${PERIODIC_PREFIX}${encodeURIComponent(scope.userId)}/${scope.role}`;
}
export function overviewDay(now = Date.now()): string {
  const date = new Date(now);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
export function overviewWeekEnd(day: string): string {
  const parts = day.split("-").map(Number);
  return new Date(Date.UTC(parts[0]!, parts[1]! - 1, parts[2]! + 7)).toISOString().slice(0, 10);
}
const count = z.number().int().nonnegative().safe(),
  text = z.string().max(1024),
  date = z.iso.datetime({ offset: true }),
  identity = z.string().min(1).max(200);
const route = z
  .string()
  .regex(
    /^\/(?:movies|series|comics|podcasts|audiobooks|books|periodicals|creators|games|music)(?:\/[A-Za-z0-9_/-]+)?$/
  );
const poster = z
  .string()
  .regex(/^\/api\/v1\/artwork\/poster\/[a-f0-9-]{36}(?:\?v=[a-f0-9]{64})?$/i);
const entry = z
  .object({
    id: identity,
    domain: z.enum(["movie", "episode", "comic", "podcast", "audiobook", "book"]),
    date: z.iso.date(),
    at: date.nullable(),
    releaseType: z.string().max(80),
    title: text,
    detail: z.null(),
    parentId: identity.nullable(),
    route: route.nullable(),
    status: z.enum(["downloaded", "missing", "unaired", "unmonitored"]),
    monitored: z.boolean(),
    hasFile: z.boolean(),
    milestone: z.enum(["premiere", "finale"]).optional(),
    posterUrl: poster.optional(),
  })
  .strict();
const weekly = z
  .object({
    bookAnnouncementsIncomplete: z.boolean(),
    range: z.object({ start: z.iso.date(), end: z.iso.date() }).strict(),
    entries: z.array(entry).max(1000),
    counts: z
      .object({
        total: count,
        byDomain: z
          .object({
            movie: count,
            episode: count,
            comic: count,
            podcast: count,
            audiobook: count,
            book: count,
          })
          .strict(),
        byStatus: z
          .object({ downloaded: count, missing: count, unaired: count, unmonitored: count })
          .strict(),
      })
      .strict(),
  })
  .strict();
const download = z
  .object({
    id: identity,
    title: text,
    status: z.string().min(1).max(80),
    progress: z.number().min(0).max(1).nullable(),
    failureReason: z.null(),
    grabbedAt: date,
    downloadClientId: z.null(),
    externalClientJobId: z.null(),
    resourceRef: z.null(),
    completedAt: date.nullable(),
    correlationId: z.literal(""),
    posterUrl: poster.optional(),
  })
  .strict();
const downloads = z
  .object({
    downloads: z.array(download).max(50),
    total: count,
    nextCursor: z.null(),
    nextSearchAt: date.nullable().optional(),
  })
  .strict();
const snapshot = z
  .object({
    version: z.literal(1),
    scope: overviewScopeSchema,
    nonce: z.uuid(),
    savedAt: z.number().int().nonnegative().safe(),
    day: z.iso.date(),
    weekly,
    downloads,
  })
  .strict();
export type PeriodicOverviewSnapshot = z.infer<typeof snapshot>;
export const periodicConfigSchema = z
  .object({
    version: z.literal(1),
    enabled: z.literal(true),
    scope: overviewScopeSchema,
    nonce: z.uuid(),
    lastAttempt: z
      .object({
        at: z.number().int().nonnegative().safe(),
        state: z.enum(["updated", "failed"]),
        reason: z.enum(["network", "budget", "invalid-payload", "date-changed"]).nullable(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type PeriodicOverviewConfig = z.infer<typeof periodicConfigSchema>;
export function readPeriodicSnapshot(
  input: unknown,
  scope: OverviewScope,
  now = Date.now()
): PeriodicOverviewSnapshot | null {
  const parsed = snapshot.safeParse(input);
  if (!parsed.success) return null;
  const value = parsed.data;
  if (
    !sameOverviewScope(value.scope, scope) ||
    now - value.savedAt > PERIODIC_MAX_AGE ||
    value.savedAt > now + 30000 ||
    value.day !== overviewDay(now) ||
    value.weekly.range.start !== value.day ||
    value.weekly.range.end !== overviewWeekEnd(value.day) ||
    value.weekly.counts.total !== value.weekly.entries.length ||
    value.weekly.entries.some((row) => row.date < value.day || row.date > value.weekly.range.end) ||
    value.downloads.total < value.downloads.downloads.length
  )
    return null;
  if (
    Object.values(value.weekly.counts.byDomain).reduce((sum, n) => sum + n, 0) !==
      value.weekly.counts.total ||
    Object.values(value.weekly.counts.byStatus).reduce((sum, n) => sum + n, 0) !==
      value.weekly.counts.total ||
    new Set(value.downloads.downloads.map((row) => row.id)).size !==
      value.downloads.downloads.length
  )
    return null;
  try {
    if (new TextEncoder().encode(JSON.stringify(value)).byteLength > PERIODIC_MAX_BYTES)
      return null;
  } catch {
    return null;
  }
  return value;
}
export function periodicOverviewQueries(
  value: PeriodicOverviewSnapshot
): { key: unknown[]; data: unknown }[] {
  const scope = [value.scope.userId, false];
  return [
    { key: ["home", "this-week", value.day], data: value.weekly },
    { key: ["downloads", "active", null, ...scope], data: value.downloads },
    {
      key: ["downloads", "home", "active", ...scope],
      data: {
        downloads: value.downloads.downloads.slice(0, 8),
        total: value.downloads.total,
        nextSearchAt: value.downloads.nextSearchAt ?? null,
      },
    },
  ];
}
