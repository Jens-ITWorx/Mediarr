import type { Db } from "@mediarr/database";
import { prowlarrIdFromUrl } from "@mediarr/migration";
import { comicVineSeriesTargets, parseIssueIdentifier } from "@mediarr/comics";
import { readConflictReviews, reviewKey, type ConflictReviewState } from "./migrationConflictReviews.js";
import { isFreshEvidence } from "./downloadReadiness.js";
import {
  CONFIGURATION_EVIDENCE_MAX_AGE_MS,
  sourceTakeoverBlockers,
  type SourceEvidenceRow,
  type SourceTakeoverBlocker,
} from "./migrationSourceEvidence.js";

/** The donor apps the migration center connects to (the arr preview/apply allow-list). */
export const ARR_APPS = [
  "radarr",
  "sonarr",
  "lidarr",
  "readarr",
  "prowlarr",
  "bazarr",
  "mylar",
] as const;

/** Report kinds that describe a donor's migration progress; takeover and adoption rows are Mediarr's own. */
const ACTIVITY_MODES = [
  "preview",
  "apply",
  "files-apply",
  "indexers-apply",
  "indexers-preview",
  "shadow-decision-comparison",
] as const;
type ActivityMode = (typeof ACTIVITY_MODES)[number];
/** Bounds the grouped read: more donor instances than this are reported as truncated. */
const MAX_SOURCE_GROUPS = 200;
const MAX_INDEXERS_FOR_READINESS = 1000;

export type SourceReadinessBlocker =
  | SourceTakeoverBlocker
  | { code: "mylar_issues_incomplete" | "mylar_files_missing"; count: number }
  | { code: "prowlarr_reconcile_missing" }
  | { code: "prowlarr_indexers_missing"; at: string; count: number };

export interface SourceActivity {
  reportId: string;
  at: string;
  counts: Record<string, number>;
}

export interface SourceInstanceReadiness {
  location: string;
  lastPreview: SourceActivity | null;
  configApply: SourceActivity | null;
  filesApply: SourceActivity | null;
  indexersApply: SourceActivity | null;
  prowlarrReconcile: SourceActivity | null;
  activeProxyIndexers: { id: string; configuredAt: string }[];
  shadowComparison: SourceActivity | null;
  /** Conflicts in the latest preview that need a decision (root-folder reminders are listed apart). */
  openConflicts: { area: string; name: string }[];
  blockers: SourceReadinessBlocker[];
  ready: boolean;
  /**
   * An instance joins the cutover once its settings were applied or its Prowlarr proxies are in use.
   */
  optedIn: boolean;
}

export interface SourceAppReadiness {
  app: string;
  /**
   * `not_started`: no migration report at all. `optional`: previewed, but no instance was applied,
   * so the operator has not opted this app in and it does not hold up the cutover.
   * `ready`/`not_ready` judge the opted-in instances only.
   */
  verdict: "ready" | "not_ready" | "not_started" | "optional";
  lastActivityAt: string | null;
  instances: SourceInstanceReadiness[];
  /** Always false: the old app's running downloads are never read (that would need its key again). */
  downloadsChecked: false;
}

export interface SourceReadinessSummary {
  generatedAt: string;
  apps: SourceAppReadiness[];
  truncated: boolean;
  seerr: { personas: Record<"radarr" | "sonarr", { urlBase: string; tokenIssued: boolean }> };
}

/** Mylar gives us no paths. Compare its latest applied inventory with the actual library links. */
async function mylarBlockers(db: Db, json: string): Promise<SourceReadinessBlocker[]> {
  const plan = parse(json) as { items?: unknown } | null;
  const blockers: SourceReadinessBlocker[] = [];
  let incomplete = 0, missing = 0;
  if (!Array.isArray(plan?.items)) return [{ code: "mylar_issues_incomplete", count: 1 }];
  for (const item of plan.items) {
    if (item?.kind === "indexer") continue;
    const series = item?.payload;
    if (item?.kind !== "comic-series" || typeof series?.comicVineId !== "string" ||
        !Array.isArray(series.issues) || !series.issues.length) {
      incomplete++;
      continue;
    }
    const [target, other] = await comicVineSeriesTargets(db, series.comicVineId);
    if (!target || other || (item.existingIdentityId && item.existingIdentityId !== target)) {
      incomplete++;
      continue;
    }
    const issues = await db.selectFrom("comic_issues as issue")
      .leftJoin("file_assets as asset", "issue.file_asset_id", "asset.id")
      .select(["issue.issue_sort_key", "asset.id", "asset.missing_since", "asset.size_bytes"])
      .where("issue.series_identity_id", "=", target).execute();
    const known = new Map(issues.map((row) => [row.issue_sort_key, row]));
    const seen = new Set<string>();
    let invalid = known.size !== issues.length;
    for (const issue of series.issues) {
      if (typeof issue?.identifier !== "string" || !issue.identifier.trim() ||
          typeof issue.donorStatus !== "string" || !issue.donorStatus.trim()) {
        invalid = true;
        continue;
      }
      const key = parseIssueIdentifier(issue.identifier).sortKey;
      const current = known.get(key);
      if (!current || seen.has(key)) invalid = true;
      seen.add(key);
      if (/^(downloaded|snatched)$/i.test(issue.donorStatus) &&
          (!current?.id || current.missing_since !== null || !(Number(current.size_bytes) > 0)))
        missing++;
    }
    if (invalid) incomplete++;
  }
  if (incomplete) blockers.push({ code: "mylar_issues_incomplete", count: incomplete });
  if (missing) blockers.push({ code: "mylar_files_missing", count: missing });
  return blockers;
}

interface ActivityRow extends SourceEvidenceRow {
  source_app: string;
  source_location: string;
  mode: string;
}

const numbers = (value: unknown, keys: readonly string[]): Record<string, number> => {
  const out: Record<string, number> = {};
  if (!value || typeof value !== "object") return out;
  for (const key of keys) {
    const n = (value as Record<string, unknown>)[key];
    if (typeof n === "number" && Number.isFinite(n)) out[key] = n;
  }
  return out;
};
const parse = (json: string | null): unknown => {
  try {
    return JSON.parse(json ?? "null") as unknown;
  } catch {
    return null;
  }
};
const listOf = (value: unknown): { area?: unknown; name?: unknown; reason?: unknown }[] =>
  Array.isArray(value) ? (value as { area?: unknown; name?: unknown; reason?: unknown }[]) : [];

function activity(row: ActivityRow | undefined): SourceActivity | null {
  if (!row) return null;
  const plan = parse(row.plan) as Record<string, unknown> | null;
  const result = parse(row.result) as Record<string, unknown> | null;
  let counts: Record<string, number> = {};
  switch (row.mode as ActivityMode) {
    case "preview": {
      const conflicts = listOf(plan?.conflicts);
      counts = {
        items: Array.isArray(plan?.items) ? plan.items.length : 0,
        unsupported: listOf(plan?.unsupported).length,
        conflicts: conflicts.filter((note) => note.area !== "root-folder").length,
        rootFolderNotes: conflicts.filter((note) => note.area === "root-folder").length,
      };
      break;
    }
    case "apply":
      counts = {
        ...numbers(result, ["created", "merged", "skipped"]),
        failed: Array.isArray(result?.failed) ? result.failed.length : 0,
      };
      break;
    case "files-apply": {
      counts = numbers(plan?.counts, [
        "donorFiles",
        "verified",
        "sizeMismatch",
        "unverifiable",
        "missingOnDisk",
        "unmatchedItem",
        "unmatchedEpisode",
        "unmatchedTrack",
        "markedMissing",
      ]);
      const identity = plan?.sonarrIdentity as Record<string, unknown> | undefined;
      if (row.source_app === "sonarr" && identity?.version === 1 && identity.linked === 0) {
        const { retained, held } = numbers(identity, ["retained", "held"]);
        if (retained !== undefined && held !== undefined &&
            Number.isSafeInteger(retained) && Number.isSafeInteger(held) &&
            retained >= 0 && held >= 0 && retained + held === counts.donorFiles) {
          counts.sonarrRetained = retained;
          counts.sonarrHeld = held;
        }
      }
      break;
    }
    case "indexers-preview":
      counts = numbers(plan?.counts, [
        "prowlarr",
        "mediarr",
        "matched",
        "withDifferences",
        "missingInMediarr",
        "extraInMediarr",
      ]);
      Object.assign(counts, numbers(plan?.dependencies, ["enabledMissing"]));
      break;
    case "indexers-apply":
      counts = { created: listOf(result?.created).length };
      break;
    case "shadow-decision-comparison":
      counts = {
        ...numbers(result, ["compared"]),
        ...numbers((result as { counts?: unknown } | null)?.counts, [
          "same_release",
          "different_release",
          "unmapped",
          "representation_ambiguous",
          "acquisition_blocked",
          "error",
        ]),
      };
      break;
  }
  return { reportId: row.id, at: row.created_at, counts };
}

function exactProwlarrMatches(row: ActivityRow | undefined) {
  const plan = parse(row?.plan ?? null) as { matched?: unknown } | null;
  const matches: unknown[] = Array.isArray(plan?.matched) ? plan.matched : [];
  return new Set(matches.flatMap((candidate) => {
    const match = candidate as {
      mediarrId?: unknown; route?: unknown; prowlarrId?: unknown;
      prowlarr?: { enable?: unknown; protocol?: unknown };
    } | null;
    return match?.route === "proxy" && typeof match.mediarrId === "string" &&
      typeof match.prowlarrId === "number" && match.prowlarr?.enable === true
      ? [JSON.stringify([match.mediarrId, match.prowlarrId, match.prowlarr.protocol])]
      : [];
  }));
}

/** Recognize an unreviewed deployment endpoint so a missing report can be requested. */
function unreviewedProwlarrLocation(url: string): string | null {
  try {
    const endpoint = new URL(url);
    const path = /^(.*)\/\d+\/api\/?$/.exec(endpoint.pathname)?.[1];
    const namedProwlarr = /(?:^|[.-])prowlarr(?:[.-]|$)/i.test(endpoint.hostname) ||
      endpoint.pathname.split("/").includes("prowlarr");
    return path !== undefined && (endpoint.port === "9696" || namedProwlarr)
      ? `${endpoint.origin}${path}` : null;
  } catch {
    return null;
  }
}

/**
 * ST115/ST116: a read-only summary per donor app from its latest migration reports, with a verdict
 * that applies the Full-takeover rules (sourceTakeoverBlockers) to each donor instance. Unknown or
 * never-run is never ready. Reads only Mediarr's own tables; no donor, client or media access.
 */
export async function sourceReadiness(db: Db, now: number = Date.now()): Promise<SourceReadinessSummary> {
  const groups = await db
    .selectFrom("migration_reports")
    .select((eb) => [
      "source_app",
      "source_location",
      "mode",
      eb.fn.max("created_at").as("latest"),
    ])
    .where("mode", "in", ACTIVITY_MODES as never)
    .where("source_app", "!=", "mediarr")
    .where((eb) =>
      eb.or([eb("source_version", "is", null), eb("source_version", "!=", "config-bundle-1")])
    )
    .groupBy(["source_app", "source_location", "mode"])
    .orderBy("source_app")
    .orderBy("source_location")
    .limit(MAX_SOURCE_GROUPS + 1)
    .execute();
  const rows: ActivityRow[] = [];
  for (const group of groups.slice(0, MAX_SOURCE_GROUPS)) {
    // Same tie-break as the Full-takeover evidence scan: newest first, then id.
    const row = await db
      .selectFrom("migration_reports")
      .select(["id", "source_app", "source_location", "mode", "created_at", "plan", "result"])
      .where("source_app", "=", group.source_app)
      .where("source_location", "=", group.source_location)
      .where("mode", "=", group.mode)
      .where("created_at", "=", String(group.latest))
      .where((eb) =>
        eb.or([eb("source_version", "is", null), eb("source_version", "!=", "config-bundle-1")])
      )
      .orderBy("id")
      .limit(1)
      .executeTakeFirst();
    if (row) rows.push(row);
  }

  // ST119: notes the operator marked handled no longer count as open (bound to the exact note text).
  const reviews = new Map<string, Map<string, ConflictReviewState>>();
  for (const location of new Set(rows.map((row) => row.source_location)))
    reviews.set(location, await readConflictReviews(db, location));
  const enabledIndexers = await db.selectFrom("indexers").select(["id", "url", "protocol", "updated_at"])
    .where("enabled", "=", 1).where("protocol", "in", ["torznab", "newznab"])
    .orderBy("id").limit(MAX_INDEXERS_FOR_READINESS + 1).execute();
  const truncated = groups.length > MAX_SOURCE_GROUPS || enabledIndexers.length > MAX_INDEXERS_FOR_READINESS;
  const apps = new Set<string>([...ARR_APPS, ...rows.map((row) => row.source_app)]);
  const summaries: SourceAppReadiness[] = [];
  for (const app of apps) {
    const own = rows.filter((row) => row.source_app === app);
    const sourceLocations = [...new Set(own.map((row) => row.source_location))];
    const unreviewedLocations = app === "prowlarr" ? enabledIndexers.flatMap(({ url }) => {
      if (sourceLocations.some((location) => prowlarrIdFromUrl(url, location) !== null)) return [];
      const location = unreviewedProwlarrLocation(url);
      return location ? [location] : [];
    }) : [];
    const locations = [...new Set([...sourceLocations, ...unreviewedLocations])].sort();
    const instances: SourceInstanceReadiness[] = [];
    for (const location of locations) {
      const pick = (mode: ActivityMode) =>
        own.find((row) => row.source_location === location && row.mode === mode);
      const configRow = pick("apply");
      const filesRow = pick("files-apply");
      const previewRow = pick("preview");
      const prowlarrRow = pick("indexers-preview");
      const indexersRow = app === "prowlarr" ? pick("indexers-apply") : undefined;
      const activeProxies = app === "prowlarr"
        ? enabledIndexers.slice(0, MAX_INDEXERS_FOR_READINESS).flatMap(({ id, url, protocol, updated_at }) => {
          const prowlarrId = prowlarrIdFromUrl(url, location);
          return prowlarrId === null ? [] : [{
            id, prowlarrId, configuredAt: updated_at, protocol: protocol === "torznab" ? "torrent" : "usenet",
          }];
        })
        : [];
      const blockers: SourceReadinessBlocker[] = !configRow && (indexersRow || activeProxies.length > 0)
        ? []
        : sourceTakeoverBlockers(app, configRow ?? null, filesRow ?? null, now);
      const prowlarrReconcile = activity(prowlarrRow);
      if (app === "mylar" && configRow && !blockers.some(row => row.code === "config_apply_failed"))
        blockers.push(...await mylarBlockers(db, configRow.plan));
      if (app === "prowlarr") {
        const missing = prowlarrReconcile?.counts.enabledMissing ?? prowlarrReconcile?.counts.missingInMediarr;
        const reconcileAt = Date.parse(prowlarrReconcile?.at ?? "");
        const latestApply = Math.max(
          configRow ? Date.parse(configRow.created_at) : 0,
          indexersRow ? Date.parse(indexersRow.created_at) : 0
        );
        const exactMatches = exactProwlarrMatches(prowlarrRow);
        if (!prowlarrReconcile || !isFreshEvidence(prowlarrReconcile.at, CONFIGURATION_EVIDENCE_MAX_AGE_MS, now)
          || !(reconcileAt >= latestApply)
          || missing === undefined || !Number.isSafeInteger(missing) || missing < 0
          || activeProxies.some(({ id, prowlarrId, configuredAt, protocol }) =>
            !(Date.parse(configuredAt) <= reconcileAt) ||
            !exactMatches.has(JSON.stringify([id, prowlarrId, protocol])))) {
          blockers.push({ code: "prowlarr_reconcile_missing" });
        } else if (missing > 0) {
          blockers.push({ code: "prowlarr_indexers_missing", at: prowlarrReconcile.at, count: missing });
        } else if (activeProxies.length > 0 && exactMatches.size !== activeProxies.length) {
          blockers.push({ code: "prowlarr_reconcile_missing" });
        }
      }
      const previewPlan = parse((previewRow ?? configRow)?.plan ?? null) as { conflicts?: unknown } | null;
      instances.push({
        location,
        lastPreview: activity(previewRow),
        configApply: activity(configRow ?? indexersRow),
        filesApply: activity(filesRow),
        indexersApply: activity(indexersRow),
        prowlarrReconcile,
        activeProxyIndexers: activeProxies.map(({ id, configuredAt }) => ({ id, configuredAt })),
        shadowComparison: activity(pick("shadow-decision-comparison")),
        openConflicts: listOf(previewPlan?.conflicts)
          .filter((note) => note.area !== "root-folder")
          .filter(
            (note) =>
              reviews.get(location)?.get(reviewKey(String(note.area ?? ""), String(note.name ?? ""), String(note.reason ?? ""))) !== "handled"
          )
          .map((note) => ({ area: String(note.area ?? ""), name: String(note.name ?? "") })),
        blockers,
        ready: blockers.length === 0,
        optedIn: configRow !== undefined || indexersRow !== undefined || activeProxies.length > 0,
      });
    }
    const lastActivityAt =
      own.map((row) => row.created_at).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
    summaries.push({
      app,
      verdict: (() => {
        if (instances.length === 0) return "not_started";
        const optedIn = instances.filter((instance) => instance.optedIn);
        if (optedIn.length === 0) return "optional";
        return optedIn.every((instance) => instance.ready) ? "ready" : "not_ready";
      })(),
      lastActivityAt,
      instances,
      downloadsChecked: false,
    });
  }

  // Seerr is repointed, never migrated: only whether its compat persona tokens exist (read-only).
  const tokens = await db
    .selectFrom("api_tokens")
    .select(["scopes"])
    .where("revoked_at", "is", null)
    .execute();
  const hasScope = (scope: string): boolean =>
    tokens.some((token) => {
      const scopes = parse(token.scopes);
      return Array.isArray(scopes) && scopes.includes(scope);
    });
  const radarrDual = hasScope("compat:radarr");
  const radarrLibrary = hasScope("compat:radarr-library");
  const sonarrDual = hasScope("compat:sonarr");
  const sonarrLibrary = hasScope("compat:sonarr-library");
  return {
    generatedAt: new Date(now).toISOString(),
    apps: summaries,
    truncated,
    seerr: {
      personas: {
        radarr: {
          urlBase: radarrLibrary && !radarrDual ? "/compat/radarr-library" : "/compat/radarr",
          tokenIssued: radarrDual || radarrLibrary,
        },
        sonarr: {
          urlBase: sonarrLibrary && !sonarrDual ? "/compat/sonarr-library" : "/compat/sonarr",
          tokenIssued: sonarrDual || sonarrLibrary,
        },
      },
    },
  };
}
