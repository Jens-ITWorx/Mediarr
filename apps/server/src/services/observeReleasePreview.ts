import type { Db } from "@mediarr/database";
import { sql } from "@mediarr/database";
import type { HuntPreviewResult } from "@mediarr/release-engine";
import { hideAdultRef, hidePrivateCorrelation } from "./adultScope.js";
import { summarizeHeldBackActions } from "./heldBackActions.js";

/**
 * SN112: "what will Mediarr start doing once Observe is off?" — a read-only preview built from
 * Mediarr's own tables only (event log, job queue, schedules, Hunt campaigns, grabs). Every section
 * is read on its own: a failed section reports `available: false` and never reads as 0. Every list
 * and count is bounded and says when it was truncated. Nothing here writes, enqueues or contacts a
 * client, indexer or donor; the Hunt part uses the existing read-only campaign simulation.
 */

/** At most this many job types are listed; the rest is still counted in `total`. */
export const RELEASE_PREVIEW_MAX_GROUPS = 50;
/** Counts stop at this value and report `truncated` instead of scanning further. */
export const RELEASE_PREVIEW_COUNT_CAP = 10_000;
/** At most this many active Hunt campaigns are simulated, each over at most this many targets. */
export const RELEASE_PREVIEW_MAX_CAMPAIGNS = 5;
export const RELEASE_PREVIEW_CAMPAIGN_TARGETS = 50;

export type Unavailable = { available: false };

export interface ReleasePreviewHeldBack {
  available: true;
  since: string;
  total: number;
  groups: { kind: "job" | "acquire" | "import"; jobType: string | null; effectClass: string | null; count: number }[];
  truncated: boolean;
}

export interface ReleasePreviewJobGroup {
  jobType: string;
  /** queued jobs of this type that become runnable */
  queued: number;
  /** enabled recurring schedules of this type */
  schedules: number;
  /** the earliest queued run time or schedule next run of this type */
  nextDueAt: string | null;
}

export interface ReleasePreviewJobs {
  available: true;
  /** queued jobs in total (bounded by the cap) */
  queued: number;
  /** enabled recurring schedules in total */
  schedules: number;
  groups: ReleasePreviewJobGroup[];
  truncated: boolean;
}

export interface ReleasePreviewCampaign {
  id: string;
  name: string;
  type: string;
  domain: string | null;
  /** inspected wanted targets whose search is due now (outside the campaign cooldown) */
  dueNow: number;
  coolingDown: number;
  queueBlocked: boolean;
  truncated: boolean;
}

export interface ReleasePreviewWanted {
  available: true;
  /** wanted targets due now across the simulated campaigns */
  dueNow: number;
  /** active Hunt campaigns in total */
  activeCampaigns: number;
  campaigns: ReleasePreviewCampaign[];
  truncated: boolean;
}

export interface ReleasePreviewImports {
  available: true;
  /** finished downloads that wait for import */
  waiting: number;
  oldestCompletedAt: string | null;
  truncated: boolean;
}

export interface ObserveReleasePreview {
  generatedAt: string;
  heldBack: ReleasePreviewHeldBack | Unavailable;
  jobs: ReleasePreviewJobs | Unavailable;
  wanted: ReleasePreviewWanted | Unavailable;
  imports: ReleasePreviewImports | Unavailable;
}

export interface HuntPreviewer {
  preview(campaignId: string, limit?: number): Promise<HuntPreviewResult | null>;
}

const iso = (value: unknown): string | null =>
  value instanceof Date ? value.toISOString() : typeof value === "string" && value ? value : null;

async function section<T>(read: () => Promise<T>): Promise<T | Unavailable> {
  try {
    return await read();
  } catch {
    return { available: false };
  }
}

async function heldBackSection(db: Db, since: string, hidePrivate: boolean, now: Date): Promise<ReleasePreviewHeldBack> {
  const summary = await summarizeHeldBackActions(db, { since, hidePrivate, now });
  return {
    available: true,
    since: summary.since,
    total: summary.total,
    groups: summary.groups.map((g) => ({ kind: g.kind, jobType: g.jobType, effectClass: g.effectClass, count: g.count })),
    truncated: summary.truncated,
  };
}

async function jobsSection(db: Db, hidePrivate: boolean): Promise<ReleasePreviewJobs> {
  let queuedBase = db.selectFrom("jobs").where("jobs.status", "=", "queued");
  if (hidePrivate)
    queuedBase = queuedBase
      .where(hideAdultRef("jobs.resource_ref"))
      .where(hidePrivateCorrelation("jobs.correlation_id"))
      .where(sql<boolean>`substr(jobs.type, 1, 6) <> 'adult.'`);
  // A capped count: never scans past the cap, and says so when it stopped there.
  const capped = await db
    .selectFrom(queuedBase.select(sql<number>`1`.as("one")).limit(RELEASE_PREVIEW_COUNT_CAP + 1).as("capped"))
    .select(sql<number>`count(*)`.as("n"))
    .executeTakeFirstOrThrow();
  const queuedCount = Number(capped.n);
  const queuedGroups = await queuedBase
    .select(["jobs.type as type", sql<number>`count(*)`.as("n"), sql<string>`min(jobs.run_at)`.as("next")])
    .groupBy("jobs.type")
    .orderBy(sql`count(*)`, "desc")
    .orderBy("jobs.type")
    .limit(RELEASE_PREVIEW_MAX_GROUPS + 1)
    .execute();
  let scheduleBase = db.selectFrom("job_schedules").where("job_schedules.enabled", "=", 1);
  if (hidePrivate) scheduleBase = scheduleBase.where(sql<boolean>`substr(job_schedules.job_type, 1, 6) <> 'adult.'`);
  const scheduleGroups = await scheduleBase
    .select([
      "job_schedules.job_type as type",
      sql<number>`count(*)`.as("n"),
      sql<string>`min(job_schedules.next_run_at)`.as("next"),
    ])
    .groupBy("job_schedules.job_type")
    .orderBy("job_schedules.job_type")
    .limit(RELEASE_PREVIEW_MAX_GROUPS + 1)
    .execute();

  const merged = new Map<string, ReleasePreviewJobGroup>();
  const earliest = (a: string | null, b: string | null) => (a === null ? b : b === null ? a : a < b ? a : b);
  for (const row of queuedGroups.slice(0, RELEASE_PREVIEW_MAX_GROUPS))
    merged.set(row.type, { jobType: row.type, queued: Number(row.n), schedules: 0, nextDueAt: iso(row.next) });
  let schedules = 0;
  for (const row of scheduleGroups.slice(0, RELEASE_PREVIEW_MAX_GROUPS)) {
    schedules += Number(row.n);
    const existing = merged.get(row.type);
    if (existing) {
      existing.schedules = Number(row.n);
      existing.nextDueAt = earliest(existing.nextDueAt, iso(row.next));
    } else merged.set(row.type, { jobType: row.type, queued: 0, schedules: Number(row.n), nextDueAt: iso(row.next) });
  }
  const groups = [...merged.values()].sort(
    (a, b) => b.queued - a.queued || (a.nextDueAt ?? "~").localeCompare(b.nextDueAt ?? "~") || a.jobType.localeCompare(b.jobType)
  );
  return {
    available: true,
    queued: Math.min(queuedCount, RELEASE_PREVIEW_COUNT_CAP),
    schedules,
    groups: groups.slice(0, RELEASE_PREVIEW_MAX_GROUPS),
    truncated:
      queuedCount > RELEASE_PREVIEW_COUNT_CAP ||
      queuedGroups.length > RELEASE_PREVIEW_MAX_GROUPS ||
      scheduleGroups.length > RELEASE_PREVIEW_MAX_GROUPS ||
      groups.length > RELEASE_PREVIEW_MAX_GROUPS,
  };
}

async function wantedSection(db: Db, hunt: HuntPreviewer, hidePrivate: boolean): Promise<ReleasePreviewWanted> {
  let activeBase = db.selectFrom("campaigns").where("campaigns.state", "=", "active");
  if (hidePrivate)
    activeBase = activeBase.where(sql<boolean>`(campaigns.domain is null or substr(campaigns.domain, 1, 5) <> 'adult')`);
  const active = await activeBase
    .select(["campaigns.id as id"])
    .orderBy("campaigns.created_at")
    .orderBy("campaigns.id")
    .limit(RELEASE_PREVIEW_MAX_CAMPAIGNS + 1)
    .execute();
  const totalActive = Number(
    (await activeBase.select(sql<number>`count(*)`.as("n")).executeTakeFirstOrThrow()).n
  );
  const campaigns: ReleasePreviewCampaign[] = [];
  for (const row of active.slice(0, RELEASE_PREVIEW_MAX_CAMPAIGNS)) {
    // The existing read-only simulation: same targets and cooldowns as a tick, never a search.
    const preview = await hunt.preview(row.id, RELEASE_PREVIEW_CAMPAIGN_TARGETS);
    if (!preview) continue;
    campaigns.push({
      id: preview.campaignId,
      name: preview.campaign.name,
      type: preview.campaign.type,
      domain: preview.campaign.domain,
      dueNow: preview.counts.eligibleNow,
      coolingDown: preview.counts.coolingDown,
      queueBlocked: preview.queueBlocked,
      truncated: preview.truncated,
    });
  }
  return {
    available: true,
    dueNow: campaigns.reduce((sum, c) => sum + c.dueNow, 0),
    activeCampaigns: totalActive,
    campaigns,
    truncated: totalActive > campaigns.length || campaigns.some((c) => c.truncated),
  };
}

async function importsSection(db: Db, hidePrivate: boolean): Promise<ReleasePreviewImports> {
  let base = db.selectFrom("grabs").where("grabs.status", "=", "completed");
  if (hidePrivate)
    base = base.where(hideAdultRef("grabs.resource_ref")).where(hidePrivateCorrelation("grabs.correlation_id"));
  const capped = await db
    .selectFrom(base.select(sql<number>`1`.as("one")).limit(RELEASE_PREVIEW_COUNT_CAP + 1).as("capped"))
    .select(sql<number>`count(*)`.as("n"))
    .executeTakeFirstOrThrow();
  const oldest = await base
    .select(sql<string | null>`min(grabs.completed_at)`.as("oldest"))
    .executeTakeFirst();
  const waiting = Number(capped.n);
  return {
    available: true,
    waiting: Math.min(waiting, RELEASE_PREVIEW_COUNT_CAP),
    oldestCompletedAt: iso(oldest?.oldest),
    truncated: waiting > RELEASE_PREVIEW_COUNT_CAP,
  };
}

export async function observeReleasePreview(
  db: Db,
  hunt: HuntPreviewer,
  options: { since: string; hidePrivate: boolean; now?: Date }
): Promise<ObserveReleasePreview> {
  const now = options.now ?? new Date();
  return {
    generatedAt: now.toISOString(),
    heldBack: await section(() => heldBackSection(db, options.since, options.hidePrivate, now)),
    jobs: await section(() => jobsSection(db, options.hidePrivate)),
    wanted: await section(() => wantedSection(db, hunt, options.hidePrivate)),
    imports: await section(() => importsSection(db, options.hidePrivate)),
  };
}
