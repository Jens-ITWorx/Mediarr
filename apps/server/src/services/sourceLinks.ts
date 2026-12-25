import { randomUUID } from "node:crypto";
import type { SecretBox } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import {
  applyPlan,
  ArrProfileAssignmentError,
  planFromArr,
  planFromMylar,
  predictPlanChanges,
  readArrOwners,
  readArrSnapshot,
  readMylarSnapshot,
  readProwlarrState,
  reconcileWithProwlarr,
  settleIndexerKeyMerges,
  storeReport,
  type ApplyResult,
  type ArrConnection,
  type MigrationPlan,
  prowlarrIdFromUrl,
} from "@mediarr/migration";
import type { HttpRequester } from "@mediarr/networking";
import type { ARR_APPS } from "./migrationSourceReadiness.js";
import { requiresFileReconciliation } from "./migrationSourceEvidence.js";
import { followSourceChanges, type FollowReport, type RemovedSourceItem } from "./sourceFollow.js";
import { pruneMigrationReports } from "./migrationReportRetention.js";

export type SourceApp = (typeof ARR_APPS)[number];
export interface PathMapping { from: string; to: string }

/** The reviewed options a donor import carries; absence keeps the legacy plan shape. */
export interface ArrPlanInput {
  app: SourceApp;
  url: string;
  apiKey: string;
  arrSizePolicy?: "native-reviewed" | undefined;
  arrProfileAssignments?: NonNullable<MigrationPlan["options"]>["arrProfileAssignments"] | undefined;
  arrPolicyRepair?: true | undefined;
}

/** A donor URL as the migration reports store it (`source_location`). */
export const sourceLocation = (url: string) => url.replace(/\/+$/, "");

/** The sealed key of a kept donor link, so a reviewed step can run without typing it again. */
export async function keptSourceKey(
  db: Db, cipher: SecretBox | undefined, app: SourceApp, url: string
): Promise<string | undefined> {
  if (!cipher) return undefined;
  const row = await db.selectFrom("source_links").select("api_key")
    .where("app", "=", app).where("location", "=", sourceLocation(url)).executeTakeFirst();
  return row ? cipher.decrypt(row.api_key) : undefined;
}

/**
 * Build the migration plan for one donor app: the same reading and planning the Migration Center
 * preview and apply use, shared with the scheduled source sync so both import exactly alike.
 */
export async function buildArrPlan(
  db: Db, http: HttpRequester, body: ArrPlanInput, cipher?: Pick<SecretBox, "decrypt">
): Promise<MigrationPlan> {
  if (body.arrPolicyRepair && (body.arrSizePolicy !== "native-reviewed" ||
      (body.app !== "radarr" && body.app !== "sonarr")))
    throw new AppError(ErrorCode.VALIDATION_FAILED, "Scoped repair requires reviewed Radarr or Sonarr video policy.", 400);
  if (body.arrProfileAssignments?.length && !["radarr", "sonarr"].includes(body.app))
    throw new AppError(ErrorCode.VALIDATION_FAILED, "Profile assignments require Radarr or Sonarr.", 400);
  if (body.app === "mylar")
    return planFromMylar(db, await readMylarSnapshot(http, { url: body.url, apiKey: body.apiKey }));
  const conn: ArrConnection = { app: body.app, url: body.url, apiKey: body.apiKey };
  const snapshot = await readArrSnapshot(http, conn, body.arrPolicyRepair ? {
    existingSeriesTvdbIds: new Set(body.app === "sonarr"
      ? (await readArrOwners(db, "series")).map((owner) => owner.value)
      : []),
  } : undefined);
  let plan: MigrationPlan;
  try {
    plan = await planFromArr(
      db,
      snapshot,
      body.arrSizePolicy || body.arrProfileAssignments || body.arrPolicyRepair
        ? {
            ...(body.arrSizePolicy ? { arrSizePolicy: body.arrSizePolicy } : {}),
            ...(body.arrProfileAssignments ? { arrProfileAssignments: body.arrProfileAssignments } : {}),
            ...(body.arrPolicyRepair ? { arrPolicyRepair: true as const } : {}),
          }
        : undefined
    );
  } catch (error) {
    if (error instanceof ArrProfileAssignmentError) throw new AppError(ErrorCode.CONFLICT, error.message, 409);
    throw error;
  }
  // Prowlarr proxied indexers authenticate with the Prowlarr key itself
  for (const item of plan.items) {
    const payload = item.payload as { apiKey?: string };
    if (item.kind === "indexer" && payload.apiKey === "PROWLARR_API_KEY") payload.apiKey = body.apiKey;
  }
  // A key merge whose stored key already is Prowlarr's changes nothing: plan it as skip-exists.
  if (body.app === "prowlarr") await settleIndexerKeyMerges(db, plan, cipher);
  return plan;
}

/** What an apply needs from the server around `applyPlan`; the route and the sync job pass the same. */
export interface ArrApplyDeps {
  db: Db;
  cipher: SecretBox | undefined;
  /** Throws when the effect broker denies the class (e.g. Observe/deny-all). */
  authorizeEffect: (effectClass: "FILESYSTEM_WRITE" | "CONFIG_MUTATION", operation: string) => Promise<void>;
  backupDatabase: () => Promise<string>;
  applyOptions: Parameters<typeof applyPlan>[3];
  reloadNaming: () => Promise<void>;
  appendApplied: (payload: Record<string, unknown>) => Promise<void>;
}

/**
 * Apply a (non-repair) donor plan the reviewed way: back up first, authorize the configuration
 * mutation, apply idempotently, reload naming and store the redacted apply report.
 */
export async function applyArrPlan(
  deps: ArrApplyDeps,
  plan: MigrationPlan,
  meta: { previewReportId: string | null; backup: boolean }
): Promise<{ reportId: string; backupPath: string | null; result: ApplyResult }> {
  // A sync that finds nothing new still records an apply (fresh evidence) but needs no backup.
  const backupPath = meta.backup ? await deps.backupDatabase() : null;
  await deps.authorizeEffect("CONFIG_MUTATION", "migration.arr.apply");
  const result = await applyPlan(deps.db, plan, deps.cipher, deps.applyOptions);
  await deps.reloadNaming();
  const reportId = await storeReport(deps.db, plan, "apply", result);
  await deps.appendApplied({
    source: plan.source.app,
    reportId,
    previewReportId: meta.previewReportId,
    created: result.created,
    failed: result.failed.length,
  });
  return { reportId, backupPath, result };
}

// ---------------------------------------------------------------------------------------------
// Kept links

export interface SourceLinkView {
  id: string;
  app: SourceApp;
  location: string;
  enabled: boolean;
  pathMappings: PathMapping[];
  createdAt: string;
  updatedAt: string;
  lastRunAt: string | null;
  lastStatus: SourceSyncStatus | null;
  lastDetail: string | null;
}
export type SourceSyncStatus = "ok" | "failed" | "waiting";

type LinkRow = {
  id: string; app: string; location: string; api_key: string; path_mappings: string; enabled: number;
  created_at: string; updated_at: string; last_run_at: string | null; last_status: string | null; last_detail: string | null;
};

function parseMappings(json: string): PathMapping[] {
  try {
    const value = JSON.parse(json) as unknown;
    return Array.isArray(value)
      ? value.filter((m): m is PathMapping => !!m && typeof m === "object" &&
          typeof (m as PathMapping).from === "string" && typeof (m as PathMapping).to === "string")
      : [];
  } catch {
    return [];
  }
}

function view(row: LinkRow): SourceLinkView {
  return {
    id: row.id,
    app: row.app as SourceApp,
    location: row.location,
    enabled: row.enabled === 1,
    pathMappings: parseMappings(row.path_mappings),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastRunAt: row.last_run_at,
    lastStatus: (row.last_status as SourceSyncStatus | null) ?? null,
    lastDetail: row.last_detail,
  };
}

/** Kept links, without their keys. */
export async function listSourceLinks(db: Db): Promise<SourceLinkView[]> {
  const rows = await db.selectFrom("source_links").selectAll().orderBy("app").orderBy("location").execute();
  return rows.map((row) => view(row as LinkRow));
}

/** Whether this donor instance was opted in: its settings were applied at least once. */
export async function sourceWasApplied(db: Db, app: SourceApp, location: string): Promise<boolean> {
  const modes: ("apply" | "indexers-apply")[] = app === "prowlarr" ? ["apply", "indexers-apply"] : ["apply"];
  const row = await db.selectFrom("migration_reports").select("id")
    .where("source_app", "=", app).where("source_location", "=", location)
    .where("mode", "in", modes).executeTakeFirst();
  if (row) return true;
  if (app !== "prowlarr") return false;
  // Readiness counts a Prowlarr whose feeds Mediarr already relays as opted in; keeping it agrees.
  const proxies = await db.selectFrom("indexers").select("url")
    .where("enabled", "=", 1).where("protocol", "in", ["torznab", "newznab"]).execute();
  return proxies.some(({ url }) => prowlarrIdFromUrl(url, location) !== null);
}

/**
 * Keep (or replace the key of) a link for an opted-in donor instance. Requires sealed storage: a
 * donor key is never stored in plain text.
 */
export async function keepSourceLink(
  db: Db,
  cipher: SecretBox | undefined,
  input: { app: SourceApp; url: string; apiKey: string; pathMappings?: PathMapping[] | undefined }
): Promise<SourceLinkView> {
  if (!cipher)
    throw new AppError(ErrorCode.EFFECT_DENIED, "Keeping a source in sync requires encrypted credential storage.", 503);
  const location = sourceLocation(input.url);
  if (!(await sourceWasApplied(db, input.app, location)))
    throw new AppError(ErrorCode.CONFLICT, "Apply this app's settings once before keeping it in sync.", 409, {
      reason: "SOURCE_NOT_OPTED_IN",
    });
  const at = nowIso();
  const sealed = cipher.encrypt(input.apiKey);
  const mappings = input.pathMappings ? JSON.stringify(input.pathMappings) : undefined;
  await db.insertInto("source_links").values({
    id: randomUUID(), app: input.app, location, api_key: sealed,
    path_mappings: mappings ?? "[]", enabled: 1, created_at: at, updated_at: at,
    last_run_at: null, last_status: null, last_detail: null,
  }).onConflict((oc) => oc.columns(["app", "location"]).doUpdateSet({
    api_key: sealed, enabled: 1, updated_at: at,
    ...(mappings !== undefined ? { path_mappings: mappings } : {}),
  })).execute();
  const row = await db.selectFrom("source_links").selectAll()
    .where("app", "=", input.app).where("location", "=", location).executeTakeFirstOrThrow();
  return view(row as LinkRow);
}

/** Remember the path mappings a manual file reconciliation used, for a kept link of that donor. */
export async function rememberSourcePathMappings(db: Db, app: SourceApp, url: string, pathMappings: PathMapping[]): Promise<void> {
  await db.updateTable("source_links")
    .set({ path_mappings: JSON.stringify(pathMappings), updated_at: nowIso() })
    .where("app", "=", app).where("location", "=", sourceLocation(url)).execute();
}

export async function updateSourceLink(
  db: Db,
  id: string,
  patch: { enabled?: boolean | undefined; pathMappings?: PathMapping[] | undefined }
): Promise<SourceLinkView> {
  const set: { updated_at: string; enabled?: number; path_mappings?: string } = { updated_at: nowIso() };
  if (patch.enabled !== undefined) set.enabled = patch.enabled ? 1 : 0;
  if (patch.pathMappings !== undefined) set.path_mappings = JSON.stringify(patch.pathMappings);
  const updated = await db.updateTable("source_links").set(set).where("id", "=", id).executeTakeFirst();
  if (Number(updated.numUpdatedRows) !== 1) throw new AppError(ErrorCode.NOT_FOUND, "Source link not found.", 404);
  const row = await db.selectFrom("source_links").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
  return view(row as LinkRow);
}

/** Forget a link and its key. Nothing imported is changed. */
export async function forgetSourceLink(db: Db, id: string): Promise<void> {
  const deleted = await db.deleteFrom("source_links").where("id", "=", id).executeTakeFirst();
  if (Number(deleted.numDeletedRows) !== 1) throw new AppError(ErrorCode.NOT_FOUND, "Source link not found.", 404);
}

// ---------------------------------------------------------------------------------------------
// Sync

export type LibraryScanDomain = "book" | "audiobook" | "comic";

/** The library roots a kept source's files live in, for apps without donor file evidence. */
export const SCAN_DOMAINS: Partial<Record<SourceApp, LibraryScanDomain[]>> = {
  readarr: ["book", "audiobook"],
  mylar: ["comic"],
};

export interface SourceSyncDeps extends ArrApplyDeps {
  http: HttpRequester;
  /** Queue the donor file reconciliation (apply) with the sealed key; returns the job id. */
  enqueueFileReconcile: (input: {
    app: "radarr" | "sonarr" | "lidarr"; url: string; apiKeySealed: string; pathMappings: PathMapping[]; idempotencyKey: string;
  }) => Promise<string>;
  /**
   * Queue the existing-library scan of every registered root of these domains (owner decision
   * 2026-12-16, slice 6): Readarr's and Mylar's APIs give no usable file evidence, so their files are
   * registered in place by the same scan an operator runs by hand. Returns the job ids.
   */
  enqueueLibraryScan: (domains: LibraryScanDomain[]) => Promise<string[]>;
  /** Store a fresh Prowlarr comparison report; returns its id. */
  compareProwlarr: (input: { url: string; apiKey: string }) => Promise<string>;
  /** Say once in Attention that a kept link fails, or clear that. */
  reportFailure: (link: SourceLinkView, detail: string | null) => Promise<void>;
  /** Name in Attention what this sync unmonitored because the donor no longer lists it. */
  reportRemoved?: (link: SourceLinkView, removed: { total: number; items: RemovedSourceItem[] }) => Promise<void>;
  /** True when an effect denial means "not now" (Observe/deny-all), not a failure. */
  isEffectDenied: (error: unknown) => boolean;
}

export interface SourceSyncOutcome {
  linkId: string;
  app: SourceApp;
  location: string;
  status: SourceSyncStatus;
  detail: string;
  previewReportId?: string;
  applyReportId?: string;
  created?: number;
  filesJobId?: string;
  scanJobIds?: string[];
  prowlarrReportId?: string;
  follow?: FollowReport;
}

/** Donors whose items carry a monitored flag Mediarr follows. */
const FOLLOW_APPS = new Set<SourceApp>(["radarr", "sonarr", "lidarr"]);

/** The reviewed options of the latest apply for this donor instance, so a sync repeats them. */
async function latestApplyOptions(db: Db, app: SourceApp, location: string): Promise<MigrationPlan["options"]> {
  const row = await db.selectFrom("migration_reports").select("plan")
    .where("source_app", "=", app).where("source_location", "=", location).where("mode", "=", "apply")
    .orderBy("created_at", "desc").limit(1).executeTakeFirst();
  if (!row) return undefined;
  try {
    const options = (JSON.parse(row.plan) as MigrationPlan).options;
    // Scoped repair is a one-off reviewed action, never repeated by a sync.
    if (!options) return undefined;
    const { arrPolicyRepair: _repair, ...rest } = options;
    return Object.keys(rest).length ? rest : undefined;
  } catch {
    return undefined;
  }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500);

/** Repeat the reviewed import of one kept link: preview, apply, then file or indexer evidence. */
export async function syncSourceLink(deps: SourceSyncDeps, row: LinkRow, runId: string): Promise<SourceSyncOutcome> {
  const link = view(row);
  const base: SourceSyncOutcome = { linkId: link.id, app: link.app, location: link.location, status: "ok", detail: "" };
  let outcome: SourceSyncOutcome;
  try {
    if (!deps.cipher) throw new Error("secrets are locked; cannot open the source API key");
    const apiKey = deps.cipher.decrypt(row.api_key);
    const options = await latestApplyOptions(deps.db, link.app, link.location);
    const plan = await buildArrPlan(deps.db, deps.http, {
      app: link.app, url: link.location, apiKey,
      ...(options?.arrSizePolicy ? { arrSizePolicy: options.arrSizePolicy } : {}),
      ...(options?.arrProfileAssignments ? { arrProfileAssignments: options.arrProfileAssignments } : {}),
    }, deps.cipher);
    const previewReportId = await storeReport(deps.db, plan, "preview", null);
    // The recovery snapshot is only for a run that will change something: a repeated sync that
    // finds nothing new must not write a full database copy (that pushed daily backups out).
    const pending = await predictPlanChanges(deps.db, plan);
    const applied = await applyArrPlan(deps, plan, { previewReportId, backup: pending > 0 });
    outcome = {
      ...base, previewReportId, applyReportId: applied.reportId, created: applied.result.created,
      detail: applied.result.failed.length
        ? `${applied.result.created} added, ${applied.result.failed.length} could not be applied (${applied.result.failed[0]!.name}: ${applied.result.failed[0]!.error})`.slice(0, 500)
        : `${applied.result.created} added`,
      ...(applied.result.failed.length ? { status: "failed" as const } : {}),
    };
    // Owner rule 2026-12-16: untouched items follow the donor's monitored flag. Audit 2026-12-24:
    // what a complete read no longer lists is unmonitored when untouched, else it waits for review.
    if (FOLLOW_APPS.has(link.app)) {
      await deps.authorizeEffect("CONFIG_MUTATION", "migration.arr.apply");
      const follow = await followSourceChanges(deps.db, { app: link.app, location: link.location }, plan);
      outcome.follow = follow;
      if (follow.followed) outcome.detail += `; ${follow.followed} monitoring changes followed`;
      if (follow.missingNow) outcome.detail += `; ${follow.missingNow} no longer listed`;
      if (follow.unmonitored) {
        outcome.detail += `; ${follow.unmonitored} removed in ${link.app} unmonitored`;
        await deps.reportRemoved?.(link, { total: follow.unmonitored, items: follow.unmonitoredItems });
      }
      if (follow.heldKinds.length) outcome.detail += `; removals not judged (${follow.heldKinds.join(", ")})`;
    }
    if (requiresFileReconciliation(link.app)) {
      outcome.filesJobId = await deps.enqueueFileReconcile({
        app: link.app as "radarr" | "sonarr" | "lidarr",
        url: link.location,
        apiKeySealed: row.api_key,
        pathMappings: link.pathMappings,
        idempotencyKey: `source-sync:${link.id}:${runId}`,
      });
      outcome.detail += "; file check queued";
    }
    const scanDomains = SCAN_DOMAINS[link.app];
    if (scanDomains) {
      outcome.scanJobIds = await deps.enqueueLibraryScan(scanDomains);
      if (outcome.scanJobIds.length) outcome.detail += "; library scan queued";
    }
    if (link.app === "prowlarr")
      outcome.prowlarrReportId = await deps.compareProwlarr({ url: link.location, apiKey });
  } catch (error) {
    outcome = deps.isEffectDenied(error)
      ? { ...base, status: "waiting", detail: `Not now: ${message(error)}` }
      : { ...base, status: "failed", detail: message(error) };
  }
  await deps.db.updateTable("source_links")
    .set({ last_run_at: nowIso(), last_status: outcome.status, last_detail: outcome.detail })
    .where("id", "=", link.id).execute();
  await deps.reportFailure(link, outcome.status === "failed" ? outcome.detail : null);
  return outcome;
}

/** Sync every enabled kept link (or one, on request), one after another. */
export async function syncSourceLinks(
  deps: SourceSyncDeps,
  options: { linkId?: string | undefined; runId: string; signal?: AbortSignal | undefined }
): Promise<{ links: SourceSyncOutcome[] }> {
  let query = deps.db.selectFrom("source_links").selectAll();
  query = options.linkId ? query.where("id", "=", options.linkId) : query.where("enabled", "=", 1);
  const rows = (await query.orderBy("app").orderBy("location").execute()) as LinkRow[];
  const links: SourceSyncOutcome[] = [];
  for (const row of rows) {
    if (options.signal?.aborted) break;
    links.push(await syncSourceLink(deps, row, options.runId));
  }
  // Every run stores a preview and an apply report per link; keep only the newest of each.
  // Best effort: a retention problem never fails the sync (the retention job retries it).
  await pruneMigrationReports(deps.db).catch(() => 0);
  return { links };
}

/**
 * Compare Prowlarr's indexers with Mediarr's (read only on both sides) and store the secret-free
 * `indexers-preview` report the readiness checks read. Shared by the route and the source sync.
 */
export async function storeProwlarrComparison(
  db: Db,
  http: HttpRequester,
  health: (indexerId: string) => Promise<{ state: string; lastSuccessAt?: string | null } | null>,
  input: { url: string; apiKey: string }
): Promise<{ reportId: string; report: ReturnType<typeof reconcileWithProwlarr> }> {
  const state = await readProwlarrState(http, { url: input.url, apiKey: input.apiKey });
  const rows = await db.selectFrom("indexers")
    .select(["id", "name", "protocol", "url", "enabled", "priority"]).execute();
  // evidence-based state per indexer (bounded by the indexer count; observatory ledger only)
  const views = [];
  for (const r of rows) {
    const observed = r.enabled === 1 ? await health(r.id) : null;
    views.push({
      id: r.id, name: r.name, protocol: r.protocol, url: r.url, enabled: r.enabled === 1, priority: r.priority,
      state: r.enabled !== 1 ? "disabled" : observed && observed.lastSuccessAt ? observed.state : "untested",
    });
  }
  const report = reconcileWithProwlarr(views, state);
  const reportId = randomUUID();
  await db.insertInto("migration_reports").values({
    id: reportId,
    source_app: "prowlarr",
    source_version: state.source.version,
    source_location: state.source.location,
    mode: "indexers-preview",
    plan: JSON.stringify(report),
    result: null,
    created_at: nowIso(),
    plan_hash: null,
  }).execute();
  return { reportId, report };
}
