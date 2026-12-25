import type {
  PipelineStation,
  PipelineStationId,
  PipelineStationsResponse,
} from "@mediarr/contracts";
import { sql, type Db, type GrabsTable } from "@mediarr/database";
import { hideAdultRef, hidePrivateCorrelation } from "./adultScope.js";
import { listWanted } from "./wanted.js";

/**
 * The chain's only source of numbers. Every count is the number its own page lists:
 * - wanted: the Missing list, walked to its end (bounded, cached, refreshed behind the answer);
 * - choice: searches held back before a release is taken (acquisition_delays, pending);
 * - download: grabs on their way to a finished transfer;
 * - import: finished transfers that still wait for their import;
 * - subtitles: what the last subtitle sweep found missing.
 * Read-only.
 */
export const WANTED_WALK_PAGES = 100;
const WANTED_CACHE_MS = 60_000;
/** The walk may use at most a twentieth of the time, however large the library is. */
const WANTED_DUTY_FACTOR = 20;
/** A finished transfer that waited this long for its import needs a look. */
export const IMPORT_OVERDUE_MS = 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const TRANSFER_STATUSES: GrabsTable["status"][] = [
  "pending",
  "dispatching",
  "dispatch_unknown",
  "sent",
  "downloading",
  "reconciliation_required",
];

export interface WantedTotal {
  total: number;
  capped: boolean;
  byDomain: Record<string, number>;
  measuredAt: string;
}

export async function countWanted(
  db: Db,
  now = new Date(),
  maxPages = WANTED_WALK_PAGES
): Promise<WantedTotal> {
  const byDomain: Record<string, number> = {};
  let total = 0;
  let cursor: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const result = await listWanted(
      db,
      { state: "missing", limit: 100, ...(cursor ? { cursor } : {}) },
      now
    );
    for (const item of result.items) byDomain[item.domain] = (byDomain[item.domain] ?? 0) + 1;
    total += result.items.length;
    if (!result.nextCursor)
      return { total, capped: false, byDomain, measuredAt: now.toISOString() };
    cursor = result.nextCursor;
    // a long walk lets other requests through between its pages
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return { total, capped: true, byDomain, measuredAt: now.toISOString() };
}

interface WantedCache {
  value: WantedTotal | null;
  at: number;
  ttl: number;
  failed: boolean;
  running: Promise<void> | null;
}
const wantedCache = new WeakMap<Db, WantedCache>();

/** The last count right away; a stale or missing one is recounted behind the answer. */
function wantedTotal(db: Db, now: number): WantedCache {
  const entry: WantedCache = wantedCache.get(db) ?? {
    value: null,
    at: 0,
    ttl: 0,
    failed: false,
    running: null,
  };
  wantedCache.set(db, entry);
  if (!entry.running && now - entry.at >= entry.ttl) {
    const started = Date.now();
    entry.running = countWanted(db, new Date(now))
      .then((value) => {
        entry.value = value;
        entry.failed = false;
      })
      .catch(() => {
        entry.failed = true;
      })
      .finally(() => {
        entry.at = now;
        entry.ttl = Math.max(WANTED_CACHE_MS, (Date.now() - started) * WANTED_DUTY_FACTOR);
        entry.running = null;
      });
  }
  return entry;
}

/** Wait for a count in progress (tests and orderly shutdown). */
export async function settleWantedTotal(db: Db): Promise<void> {
  await wantedCache.get(db)?.running;
}

const RUNNING_JOBS: Record<PipelineStationId, RegExp> = {
  wanted: /search|hunt/i,
  choice: /decision|score/i,
  download: /dispatch|download|transfer/i,
  import: /import|unpack/i,
  subtitles: /^subtitles?\./i,
};

const station = (id: PipelineStationId, over: Partial<PipelineStation>): PipelineStation => ({
  id,
  count: 0,
  capped: false,
  unknown: null,
  attention: 0,
  running: false,
  measuredAt: null,
  ...over,
});

async function subtitleStation(db: Db): Promise<Partial<PipelineStation>> {
  const profile = await db
    .selectFrom("language_profiles")
    .select("id")
    .limit(1)
    .executeTakeFirst();
  if (!profile) return { count: null, unknown: "no_profile" };
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", "subtitles.lastSweep")
    .executeTakeFirst();
  let sweep: { sweptAt?: unknown; wantedTotal?: unknown } = {};
  try {
    sweep = row ? ((JSON.parse(row.value) ?? {}) as typeof sweep) : {};
  } catch {
    return { count: null, unknown: "failed" };
  }
  if (typeof sweep.sweptAt !== "string" || !Number.isSafeInteger(sweep.wantedTotal))
    return { count: null, unknown: "no_sweep" };
  return { count: Math.max(0, sweep.wantedTotal as number), measuredAt: sweep.sweptAt };
}

export async function readPipelineStations(
  db: Db,
  scope: { adult: boolean },
  now = Date.now()
): Promise<PipelineStationsResponse> {
  const wanted = wantedTotal(db, now);

  let grabs = db.selectFrom("grabs");
  let holds = db.selectFrom("acquisition_delays").where("state", "=", "pending");
  let jobs = db.selectFrom("jobs").select("type").distinct().where("status", "=", "running");
  if (!scope.adult) {
    grabs = grabs
      .where(hideAdultRef("grabs.resource_ref"))
      .where(hidePrivateCorrelation("grabs.correlation_id"));
    holds = holds
      .where(hideAdultRef("acquisition_delays.resource_ref"))
      .where(hidePrivateCorrelation("acquisition_delays.correlation_id"));
    jobs = jobs
      .where(sql<boolean>`substr(jobs.type, 1, 6) <> 'adult.'`)
      .where(hidePrivateCorrelation("jobs.correlation_id"));
  }
  const overdue = new Date(now - IMPORT_OVERDUE_MS).toISOString();
  const weekAgo = new Date(now - WEEK_MS).toISOString();
  const count = sql<number | string>`count(*)`;
  const [byStatus, stalled, late, recent, held, running, subtitles] = await Promise.all([
    grabs
      .select(["status", count.as("n")])
      .where("status", "in", [...TRANSFER_STATUSES, "completed"])
      .groupBy("status")
      .execute(),
    grabs
      .select(count.as("n"))
      .where("status", "in", ["sent", "downloading"])
      .where("stall_strikes", ">", 0)
      .executeTakeFirstOrThrow(),
    grabs
      .select(count.as("n"))
      .where("status", "=", "completed")
      .where("completed_at", "<", overdue)
      .executeTakeFirstOrThrow(),
    grabs
      .select(count.as("n"))
      .where("status", "=", "imported")
      .where("completed_at", ">=", weekAgo)
      .executeTakeFirstOrThrow(),
    holds.select(count.as("n")).executeTakeFirstOrThrow(),
    jobs.execute(),
    subtitleStation(db),
  ]);
  const grabCount = (status: GrabsTable["status"]) =>
    Number(byStatus.find((row) => row.status === status)?.n ?? 0);
  const runs = (id: PipelineStationId) => running.some((job) => RUNNING_JOBS[id].test(job.type));
  return {
    stations: [
      station("wanted", {
        count: wanted.value?.total ?? null,
        capped: wanted.value?.capped ?? false,
        unknown: wanted.value ? null : wanted.failed ? "failed" : "counting",
        measuredAt: wanted.value?.measuredAt ?? null,
        running: runs("wanted"),
      }),
      station("choice", { count: Number(held.n), running: runs("choice") }),
      station("download", {
        count: TRANSFER_STATUSES.reduce((sum, status) => sum + grabCount(status), 0),
        attention:
          grabCount("dispatch_unknown") + grabCount("reconciliation_required") + Number(stalled.n),
        running: grabCount("downloading") > Number(stalled.n) || runs("download"),
      }),
      station("import", {
        count: grabCount("completed"),
        attention: Number(late.n),
        running: runs("import"),
      }),
      station("subtitles", { ...subtitles, running: runs("subtitles") }),
    ],
    wantedByDomain: wanted.value?.byDomain ?? {},
    importedLastWeek: Number(recent.n),
  };
}
