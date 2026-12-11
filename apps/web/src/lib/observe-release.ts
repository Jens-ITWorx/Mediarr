/**
 * SN112: the read-only preview of what Mediarr starts once Observe is off
 * (GET /operations/observe/release-preview). Each section is parsed on its own: a missing or
 * malformed section is unknown, never 0, and a truncated count reads as "n+".
 */

export type Unavailable = { available: false };

export interface HeldBackSection {
  available: true;
  since: string;
  total: number;
  truncated: boolean;
}

export interface JobGroup {
  jobType: string;
  queued: number;
  schedules: number;
  nextDueAt: string | null;
}

export interface JobsSection {
  available: true;
  queued: number;
  schedules: number;
  groups: JobGroup[];
  truncated: boolean;
}

export interface WantedSection {
  available: true;
  dueNow: number;
  activeCampaigns: number;
  truncated: boolean;
}

export interface ImportsSection {
  available: true;
  waiting: number;
  oldestCompletedAt: string | null;
  truncated: boolean;
}

export interface ReleasePreview {
  generatedAt: string;
  heldBack: HeldBackSection | Unavailable;
  jobs: JobsSection | Unavailable;
  wanted: WantedSection | Unavailable;
  imports: ImportsSection | Unavailable;
}

const UNAVAILABLE: Unavailable = { available: false };

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;
const date = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const dateOrNull = (value: unknown): value is string | null => value === null || date(value);

function heldBack(value: unknown): HeldBackSection | Unavailable {
  const v = record(value);
  if (!v || v.available !== true || !date(v.since) || !count(v.total) || typeof v.truncated !== "boolean")
    return UNAVAILABLE;
  return { available: true, since: v.since, total: v.total, truncated: v.truncated };
}

function jobs(value: unknown): JobsSection | Unavailable {
  const v = record(value);
  if (!v || v.available !== true || !count(v.queued) || !count(v.schedules) || typeof v.truncated !== "boolean" || !Array.isArray(v.groups))
    return UNAVAILABLE;
  const groups: JobGroup[] = [];
  for (const raw of v.groups) {
    const g = record(raw);
    if (!g || typeof g.jobType !== "string" || !count(g.queued) || !count(g.schedules) || !dateOrNull(g.nextDueAt))
      return UNAVAILABLE;
    groups.push({ jobType: g.jobType, queued: g.queued, schedules: g.schedules, nextDueAt: g.nextDueAt });
  }
  return { available: true, queued: v.queued, schedules: v.schedules, groups, truncated: v.truncated };
}

function wanted(value: unknown): WantedSection | Unavailable {
  const v = record(value);
  if (!v || v.available !== true || !count(v.dueNow) || !count(v.activeCampaigns) || typeof v.truncated !== "boolean")
    return UNAVAILABLE;
  return { available: true, dueNow: v.dueNow, activeCampaigns: v.activeCampaigns, truncated: v.truncated };
}

function imports(value: unknown): ImportsSection | Unavailable {
  const v = record(value);
  if (!v || v.available !== true || !count(v.waiting) || !dateOrNull(v.oldestCompletedAt) || typeof v.truncated !== "boolean")
    return UNAVAILABLE;
  return { available: true, waiting: v.waiting, oldestCompletedAt: v.oldestCompletedAt, truncated: v.truncated };
}

/** The whole answer is unusable without its timestamp; otherwise each section stands alone. */
export function parseReleasePreview(value: unknown): ReleasePreview | null {
  const v = record(value);
  if (!v || !date(v.generatedAt)) return null;
  return {
    generatedAt: v.generatedAt,
    heldBack: heldBack(v.heldBack),
    jobs: jobs(v.jobs),
    wanted: wanted(v.wanted),
    imports: imports(v.imports),
  };
}

/** A count as shown: "n" or, when the server stopped counting, "n+". */
export function shownCount(n: number, truncated: boolean, format: (n: number) => string = String): string {
  return truncated ? `${format(n)}+` : format(n);
}

/** True when any readable section says it stopped at a limit. */
export function anyTruncated(preview: ReleasePreview): boolean {
  return [preview.heldBack, preview.jobs, preview.wanted, preview.imports].some(
    (section) => section.available && section.truncated
  );
}

/** True when a section could not be read: the operator must not read it as "nothing starts". */
export function anyUnavailable(preview: ReleasePreview): boolean {
  return [preview.heldBack, preview.jobs, preview.wanted, preview.imports].some((section) => !section.available);
}

/** The job types with the most queued work first, at most `limit`, for the disclosure list. */
export function topJobGroups(section: JobsSection, limit = 8): JobGroup[] {
  return section.groups.filter((g) => g.queued > 0 || g.schedules > 0).slice(0, limit);
}

/**
 * The preview belongs where Observe is actually switched off: a takeover transition from Observe or
 * Shadow to Partial or Full, or from Partial to Full (more work starts). Returning to Observe or
 * Shadow switches nothing on.
 */
export function releasesObserve(current: string, target: string): boolean {
  if (target === "full") return current !== "full";
  if (target === "partial") return current === "observe" || current === "shadow" || current === "unmanaged";
  return false;
}
