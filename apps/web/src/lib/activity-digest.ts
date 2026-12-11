import { t } from "../i18n/messages.js";

/** SN007 / OP024: what the automation did since a moment (GET /activity/digest). */
export type DigestBucket = "grabbed" | "imported" | "failed" | "held_back" | "needs_review";
export interface DigestGroup {
  bucket: DigestBucket;
  count: number;
  latestAt: string;
  types: { type: string; count: number }[];
}
export interface ActivityDigest {
  since: string;
  until: string;
  groups: DigestGroup[];
  attention: { opened: number; open: number; critical: number };
  truncated: boolean;
}

const BUCKETS: readonly DigestBucket[] = ["grabbed", "imported", "failed", "held_back", "needs_review"];
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;
const isDate = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));

/** Fail-closed: an unreadable digest throws, so "nothing happened" is never shown by mistake. */
export function parseActivityDigest(value: unknown): ActivityDigest {
  if (
    !isObject(value) ||
    !isDate(value.since) ||
    !isDate(value.until) ||
    typeof value.truncated !== "boolean" ||
    !Array.isArray(value.groups) ||
    !isObject(value.attention) ||
    !isCount(value.attention.opened) ||
    !isCount(value.attention.open) ||
    !isCount(value.attention.critical)
  )
    throw new Error(t("activityDigest.invalid"));
  for (const group of value.groups)
    if (
      !isObject(group) ||
      !BUCKETS.includes(group.bucket as DigestBucket) ||
      !isCount(group.count) ||
      !isDate(group.latestAt) ||
      !Array.isArray(group.types) ||
      !group.types.every((entry) => isObject(entry) && typeof entry.type === "string" && isCount(entry.count))
    )
      throw new Error(t("activityDigest.invalid"));
  return value as unknown as ActivityDigest;
}

/** Where each bucket is inspected in detail. */
export const BUCKET_LINKS: Record<DigestBucket, { to: "/activity" | "/operations"; hash?: string }> = {
  grabbed: { to: "/activity" },
  imported: { to: "/activity" },
  failed: { to: "/activity" },
  held_back: { to: "/activity" },
  needs_review: { to: "/operations", hash: "attention" },
};

export function bucketText(group: DigestGroup): string {
  return t(`activityDigest.bucket.${group.bucket}`, { count: group.count });
}

/** Returning after at least this long counts as "away"; shorter visits keep the overnight window. */
export const AWAY_MS = 4 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_MS = 30 * DAY_MS;

const key = (actor: string) => `mediarr.lastSeen.${actor}`;

/**
 * The window the digest covers: since the previous visit when the viewer was away long enough
 * (OP024), otherwise the last 24 hours (SN007). A broken or blocked store falls back to 24 hours.
 */
export function digestWindow(previous: string | null, now: number): { since: string; away: boolean } {
  const parsed = previous ? Date.parse(previous) : Number.NaN;
  if (Number.isFinite(parsed) && now - parsed >= AWAY_MS && now - parsed <= MAX_MS)
    return { since: new Date(parsed).toISOString(), away: true };
  return { since: new Date(now - DAY_MS).toISOString(), away: false };
}

export function readLastSeen(actor: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key(actor)) ?? null;
  } catch {
    return null;
  }
}

export function writeLastSeen(actor: string, at: string): void {
  try {
    globalThis.localStorage?.setItem(key(actor), at);
  } catch {
    // Without storage the digest keeps the 24-hour window.
  }
}
