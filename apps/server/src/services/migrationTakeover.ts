import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash, randomUUID } from "node:crypto";
import type { AppConfig } from "@mediarr/config";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import path from "node:path";
import { listBackups, readRestorability, verifyBackup } from "./backup.js";
import { hideAdultRef, hidePrivateCorrelation, hidePrivateIncident } from "./adultScope.js";
import { readCutoverClientPaths, type CutoverPathValidator } from "./cutoverClientPaths.js";
import { assessDownloadQueueEvidence, isFreshEvidence, readDownloadQueueEvidence } from "./downloadReadiness.js";
export { isFreshEvidence } from "./downloadReadiness.js";
import {
  captureMigrationScope,
  type MigrationScope,
  type MigrationScopeInput,
} from "./migrationScope.js";
import { radarrLibraryBindings } from "./radarrLibraryBindings.js";
import {
  applyResultSucceeded,
  CONFIGURATION_EVIDENCE_MAX_AGE_MS,
  FILE_EVIDENCE_MAX_AGE_MS,
  fileEvidenceComplete,
  requiresFileReconciliation,
} from "./migrationSourceEvidence.js";
import { sourceReadiness } from "./migrationSourceReadiness.js";
import { captureLibraryProof, connectionsCondition, type LibraryProbe } from "./cutoverConnections.js";
export {
  applyResultSucceeded,
  CONFIGURATION_EVIDENCE_MAX_AGE_MS,
  FILE_EVIDENCE_MAX_AGE_MS,
  fileEvidenceComplete,
  requiresFileReconciliation,
  FILE_EVIDENCE_PROBLEM_COUNTS,
  sourceTakeoverBlockers,
  type SourceEvidenceRow,
  type SourceTakeoverBlocker,
} from "./migrationSourceEvidence.js";

export type TakeoverMode = "observe" | "shadow" | "partial" | "full";
export interface TakeoverEvidence {
  configurationReportIds: string[];
  fileReportIds: string[];
  backupName: string;
  donorsStopped: boolean;
  scope?: MigrationScopeInput | undefined;
}
export interface TakeoverState {
  mode: TakeoverMode | "unmanaged";
  version: number;
  updatedAt: string | null;
  reportId: string | null;
  scope?: MigrationScope;
}
interface Preview {
  target: TakeoverMode;
  expectedVersion: number;
  expiresAt: string;
  evidence: TakeoverEvidence;
  blockers: string[];
  evidenceHash: string;
  scope?: MigrationScope;
}
const STATE_KEY = "migration.takeover.state";
type CutoverPathProof = Awaited<ReturnType<typeof readCutoverClientPaths>>;
const hash = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const emptyEvidence = (): TakeoverEvidence => ({
  configurationReportIds: [],
  fileReportIds: [],
  backupName: "",
  donorsStopped: false,
});
/** Configured library roots, resolved exactly as the runtime resolves them. */
export function configuredLibraryRoots(
  config?: Pick<AppConfig, "dataDir"> & Partial<Pick<AppConfig, "mediaRoots">>
): Partial<Record<"movie" | "book" | "audiobook", string>> {
  if (!config) return {};
  return {
    movie: config.mediaRoots?.movie ?? path.join(config.dataDir, "media", "movies"),
    book: config.mediaRoots?.book ?? path.join(config.dataDir, "media", "books"),
    audiobook: config.mediaRoots?.audiobook ?? path.join(config.dataDir, "media", "audiobooks"),
  };
}
function conflict(message: ConstructorParameters<typeof AppError>[1]): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}

/**
 * An empty client inventory cannot prove whether an uncertain dispatch reached the client.
 * The durable grab and the operator's incident are independent: resolving the notification
 * does not settle a grab, and a later client verdict does not acknowledge the notification.
 * Shared cutover screens expose only counts within the ordinary library privacy boundary.
 */
export async function readCutoverDownloadIncidents(db: Db) {
  const incidents = await db
    .selectFrom("attention_incidents")
    .select((eb) => eb.fn.countAll().as("total"))
    .where("kind", "=", "download-reconciliation")
    .where("severity", "=", "critical")
    .where("state", "in", ["open", "snoozed"])
    .where(hidePrivateIncident("attention_incidents.privacy_scope"))
    .executeTakeFirstOrThrow();
  const grabs = await db
    .selectFrom("grabs")
    .select((eb) => eb.fn.countAll().as("total"))
    .where("status", "in", ["dispatch_unknown", "reconciliation_required"])
    .where(hideAdultRef("grabs.resource_ref"))
    .where(hidePrivateCorrelation("grabs.correlation_id"))
    .executeTakeFirstOrThrow();
  return { criticalIncidents: Number(incidents.total), unreconciledGrabs: Number(grabs.total) };
}

/** Control plane only: never touches donor settings, downloads, media files or import journals. */
export class MigrationTakeoverService {
  constructor(
    private readonly db: Db,
    private readonly config?: Pick<AppConfig, "dataDir" | "database"> &
      Partial<Pick<AppConfig, "mediaRoots">>,
    private readonly validateClientPaths?: CutoverPathValidator,
    private readonly probe?: LibraryProbe
  ) {}

  async evidenceChoices() {
    const rows = await this.db
      .selectFrom("migration_reports")
      .select(["id", "source_app", "source_location", "created_at", "mode", "result"])
      .where("mode", "in", ["apply", "files-apply"])
      .orderBy("created_at", "desc")
      .limit(100)
      .execute();
    const report = (row: (typeof rows)[number]) => ({
      id: row.id,
      source: row.source_app,
      location: row.source_location,
      createdAt: row.created_at,
      result: (() => {
        try {
          return JSON.parse(row.result ?? "null") as unknown;
        } catch {
          return null;
        }
      })(),
    });
    let backups: { name: string; createdAt: string }[] = [];
    try {
      backups = this.config
        ? listBackups(this.config)
            .slice(0, 30)
            .map(({ name, createdAt }) => ({ name, createdAt }))
        : [];
    } catch {
      /* readiness check returns the actionable verification error */
    }
    const roots = await this.db
      .selectFrom("root_folders")
      .select(["id", "path", "domain"])
      .where("domain", "in", ["movie", "series", "music", "book", "audiobook"])
      .orderBy("path")
      .execute();
    const movieRoot = configuredLibraryRoots(this.config).movie;
    const movieProfiles: { qualityProfileId: string; representationProfileId: string; name: string; rootFolderId: string; path: string }[] = [];
    if (movieRoot) {
      const { directory, bindings } = await radarrLibraryBindings(this.db, movieRoot);
      if (directory && bindings.size) {
        const policies = await this.db.selectFrom("quality_profiles").select(["id", "name"])
          .where("id", "in", [...bindings.keys()]).orderBy("name").execute();
        for (const { id, name } of policies) {
          const setup = bindings.get(id);
          if (setup) movieProfiles.push({ qualityProfileId: id, representationProfileId: setup, name,
            rootFolderId: directory.id, path: movieRoot });
        }
      }
    }
    return {
      configurationReports: rows.filter((row) => row.mode === "apply").map(report),
      fileReports: rows.filter((row) => row.mode === "files-apply").map(report),
      backups,
      roots,
      movieProfiles,
    };
  }

  async state(): Promise<TakeoverState> {
    const row = await this.db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", STATE_KEY)
      .executeTakeFirst();
    if (!row) {
      const observe = await this.db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", "runtime.denyAllSideEffects")
        .executeTakeFirst();
      return {
        mode: observe?.value === "1" ? "observe" : "unmanaged",
        version: 0,
        updatedAt: null,
        reportId: null,
      };
    }
    const state = JSON.parse(row.value) as TakeoverState;
    if (
      !["observe", "shadow", "partial", "full"].includes(state.mode) ||
      !Number.isSafeInteger(state.version) ||
      state.version < 1
    )
      conflict(applicationMessage("apiMessage.invalid_takeover_state_repair_the_e8a609c5ef"));
    return state;
  }

  async preview(
    target: TakeoverMode,
    evidence: TakeoverEvidence = emptyEvidence()
  ): Promise<{ reportId: string } & Preview> {
    const state = await this.state();
    const checked = await this.check(target, evidence, state);
    const preview: Preview = {
      target,
      expectedVersion: state.version,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      evidence,
      evidenceHash: checked.evidenceHash,
      blockers: checked.blockers,
      ...(checked.scope ? { scope: checked.scope } : {}),
    };
    const reportId = randomUUID();
    await this.db
      .insertInto("migration_reports")
      .values({
        id: reportId,
        source_app: "mediarr",
        source_version: "takeover-v1",
        source_location: "local control plane",
        mode: "takeover-preview",
        plan: JSON.stringify(preview),
        result: null,
        created_at: nowIso(),
        plan_hash: hash(preview),
      })
      .execute();
    return { reportId, ...preview };
  }

  private async check(
    target: TakeoverMode,
    evidence: TakeoverEvidence,
    state: TakeoverState,
    reviewedPaths?: CutoverPathProof,
    probe: LibraryProbe | undefined = this.probe
  ): Promise<{ blockers: string[]; evidenceHash: string; scope?: MigrationScope; paths?: CutoverPathProof }> {
    const blockers: string[] = [];
    if (evidence.scope?.newMovie !== undefined && target !== "partial")
      return {
        blockers: ["A new movie can only be reviewed under Partial takeover"],
        evidenceHash: hash({ target }),
      };
    if (target !== "full" && target !== "partial")
      return { blockers, evidenceHash: hash({ target }) };
    if (!["observe", "shadow", "partial"].includes(state.mode))
      blockers.push("Enter Observe or Shadow before taking control");
    if (target === "full" && state.mode === "observe")
      blockers.push("Enter Shadow or Partial before Full takeover");
    if (!evidence.donorsStopped)
      blockers.push("Explicit acknowledgement that donor automation is stopped is required");
    const fresh = (at: string | null, maxAge: number): boolean => isFreshEvidence(at, maxAge);
    const records: unknown[] = [];
    let scope: MigrationScope | undefined;
    let paths = reviewedPaths;
    if (target === "partial") {
      try {
        if (!evidence.scope)
          throw new Error(
            "Select a movie or series domain (or a v3 Music, Book or Audiobook domain) and at least one root for Partial takeover"
          );
        scope = await captureMigrationScope(this.db, evidence.scope, {
          configuredLibraryRoots: configuredLibraryRoots(this.config),
        });
        records.push(scope);
      } catch (error) {
        blockers.push(error instanceof Error ? error.message : "Scope could not be verified");
      }
    }
    if (target === "full") {
      // Full is deployment-wide: an operator cannot cherry-pick one healthy donor and omit another
      // imported donor or its latest failed apply. Uploaded config bundles are not donor migrations.
      const known = await this.db
        .selectFrom("migration_reports")
        .select(["id", "source_app", "source_location", "source_version", "created_at"])
        .where("mode", "=", "apply")
        .orderBy("created_at", "desc")
        .orderBy("id")
        .execute();
      const latestSources = new Set<string>();
      const configuredAt = new Map<string, string>();
      for (const row of known) {
        if (row.source_version === "config-bundle-1") continue;
        const source = `${row.source_app}:${row.source_location}`;
        if (latestSources.has(source)) continue;
        latestSources.add(source);
        configuredAt.set(source, row.created_at);
        if (!evidence.configurationReportIds.includes(row.id))
          blockers.push(`Full takeover requires the latest configuration apply for ${source}`);
        records.push(row);
      }
      if (latestSources.size === 0)
        blockers.push("No donor configuration migration is available for Full takeover");
      const fileHistory = await this.db
        .selectFrom("migration_reports")
        .select(["id", "source_app", "source_location", "created_at"])
        .where("mode", "=", "files-apply")
        .orderBy("created_at", "desc")
        .orderBy("id")
        .execute();
      const latestFiles = new Set<string>();
      for (const row of fileHistory) {
        const source = `${row.source_app}:${row.source_location}`;
        if (latestFiles.has(source)) continue;
        latestFiles.add(source);
        if (!evidence.fileReportIds.includes(row.id))
          blockers.push(`Full takeover requires the latest file reconciliation for ${source}`);
        const configTime = configuredAt.get(source);
        if (!configTime || Date.parse(row.created_at) < Date.parse(configTime))
          blockers.push(
            `File reconciliation for ${source} must run after its latest configuration apply`
          );
        records.push(row);
      }
      const configurationSources = new Set<string>();
      const fileSources = new Set<string>();
      for (const [kind, ids] of [
        ["configuration", evidence.configurationReportIds],
        ["files", evidence.fileReportIds],
      ] as const) {
        if (ids.length === 0)
          blockers.push(`A successful ${kind} reconciliation report is required`);
        for (const id of new Set(ids)) {
          const row = await this.db
            .selectFrom("migration_reports")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst();
          if (!row || !fresh(
              row.created_at,
              kind === "files" ? FILE_EVIDENCE_MAX_AGE_MS : CONFIGURATION_EVIDENCE_MAX_AGE_MS
            )) {
            blockers.push(`${kind} report ${id} is absent or stale`);
            continue;
          }
          records.push(row);
          try {
            if (
              !applyResultSucceeded(row.result) ||
              row.mode !== (kind === "files" ? "files-apply" : "apply")
            ) {
              blockers.push(`${kind} report ${id} is not a successful apply`);
              continue;
            }
            const source = `${row.source_app}:${row.source_location}`;
            if (kind === "configuration") configurationSources.add(source);
            else {
              if (!fileEvidenceComplete(row.plan, row.source_app))
                blockers.push(
                  `File report ${id} contains unresolved or incomplete filesystem evidence`
                );
              fileSources.add(source);
            }
          } catch {
            blockers.push(`${kind} report ${id} is malformed`);
          }
        }
      }
      for (const source of fileSources)
        if (!configurationSources.has(source))
          blockers.push(`File source ${source} has no matching configuration apply evidence`);
      for (const source of configurationSources)
        if (requiresFileReconciliation(source.split(":")[0]!) && !fileSources.has(source))
          blockers.push(
            `Configuration source ${source} has no matching file reconciliation evidence`
          );
      // The visible checklist and the committing transition read the same donor review.
      const readiness = await sourceReadiness(this.db);
      const connections = await connectionsCondition(this.db, readiness.apps, Date.now(), probe);
      if (connections.status === "unknown")
        blockers.push("Refresh donor configuration imports to check media server updates before Full takeover");
      if (connections.status === "fail")
        blockers.push("Configure and test the matching media server integrations before Full takeover");
      records.push(connections);
      if (readiness.truncated)
        blockers.push("The donor readiness inventory is incomplete");
      for (const { app, instances } of readiness.apps) {
        for (const instance of instances.filter(({ optedIn }) => optedIn)) {
          const source = `${app}:${instance.location}`;
          if (instance.openConflicts.length > 0)
            blockers.push(`Review ${instance.openConflicts.length} open migration conflict(s) for ${source}`);
          for (const blocker of instance.blockers) {
            if (blocker.code === "mylar_issues_incomplete")
              blockers.push(`Reconcile ${blocker.count} incomplete comic series for ${source}`);
            if (blocker.code === "mylar_files_missing")
              blockers.push(`Check ${blocker.count} Mylar downloads without a current comic file for ${source}`);
            if (blocker.code === "prowlarr_reconcile_missing")
              blockers.push(`Run a fresh Prowlarr reconciliation after the latest apply for ${source}`);
            if (blocker.code === "prowlarr_indexers_missing")
              blockers.push(`Resolve ${blocker.count} missing indexer(s) for ${source}`);
          }
          records.push({
            source,
            preview: instance.lastPreview,
            indexersApply: instance.indexersApply,
            reconcile: instance.prowlarrReconcile,
            activeProxyIndexers: instance.activeProxyIndexers,
            openConflicts: instance.openConflicts,
          });
        }
      }
      // Recheck both ledgers inside the committing transaction, independently of client health.
      const incidents = await readCutoverDownloadIncidents(this.db);
      if (incidents.criticalIncidents)
        blockers.push(`Review and resolve critical download incidents in Attention before Full takeover (${incidents.criticalIncidents})`);
      if (incidents.unreconciledGrabs)
        blockers.push(`Check unreconciled downloads against the client before Full takeover (${incidents.unreconciledGrabs})`);
      const { clients, observed } = await readDownloadQueueEvidence(this.db);
      if (clients.length === 0)
        blockers.push("At least one enabled, freshly observed download client is required");
      if (!paths && this.validateClientPaths)
        paths = await readCutoverClientPaths(this.db, this.validateClientPaths);
      // Reuse the just-read network evidence inside the committing transaction only
      // while the same client configurations are current. Never wait on an adapter in it.
      if (!paths?.ready || Date.now() - paths.checkedAt > 60_000 ||
          paths.clients.length !== clients.length ||
          clients.some((client) => !paths?.clients.some((pathClient) =>
            pathClient.id === client.id && pathClient.configuredAt === client.configuredAt))) {
        blockers.push("Download client paths must be verified for the current enabled clients");
      }
      // Bind the routing configuration. Queue contents are live predicates rechecked
      // here and inside the committing transaction, including jobs added after Preview.
      records.push(clients.map(({ id, configuredAt }) => ({ id, configuredAt })));
      for (const client of clients) {
        const queue = assessDownloadQueueEvidence(client, observed);
        if (!queue.healthy)
          blockers.push(
            `Download client ${client.id} requires a fresh healthy queue observation after its last configuration change`
          );
        if (!queue.complete)
          blockers.push(`Download client ${client.id} queue inventory is incomplete or stale`);
        if (!queue.owned)
          blockers.push(
            `Download client ${client.id} still has donor-owned or unadopted jobs; resolve ownership before Full takeover`
          );
      }
    }
    try {
      const backup =
        this.config && /^[a-zA-Z0-9_-]+$/.test(evidence.backupName)
          ? listBackups(this.config).find((item) => item.name === evidence.backupName)
          : undefined;
      if (
        !this.config ||
        !backup ||
        !fresh(backup.createdAt, 15 * 60_000) ||
        !(await verifyBackup(this.config, backup.name)).ok
      )
        blockers.push("A fresh verified recovery backup is required");
      if (target === "full" && this.config) {
        const restore = readRestorability(this.config);
        if (!restore.lastRestorable || restore.lastAttempt?.ok === false)
          blockers.push("A retained backup must have passed a disposable restore drill");
      }
      records.push(backup ?? null);
    } catch {
      blockers.push("The recovery backup cannot be verified");
    }
    return { blockers, evidenceHash: hash(records), ...(scope ? { scope } : {}), ...(paths ? { paths } : {}) };
  }

  async transition(
    reportId: string,
    expectedVersion: number,
    correlationId: string
  ): Promise<TakeoverState> {
    const row = await this.db
      .selectFrom("migration_reports")
      .selectAll()
      .where("id", "=", reportId)
      .executeTakeFirst();
    if (!row || row.mode !== "takeover-preview") conflict(applicationMessage("apiMessage.unknown_takeover_preview_08020c36f6"));
    const preview = JSON.parse(row.plan) as Preview;
    if (
      row.plan_hash !== hash(preview) ||
      preview.expectedVersion !== expectedVersion ||
      !(Date.parse(preview.expiresAt) > Date.now())
    )
      conflict(applicationMessage("apiMessage.takeover_preview_is_changed_stale_8462ed05d2"));
    const state = await this.state();
    if (state.version !== expectedVersion) conflict(applicationMessage("apiMessage.takeover_state_changed_preview_again_f590f1f59e"));
    const proof = this.probe ? captureLibraryProof(this.probe) : undefined;
    const checked = await this.check(preview.target, preview.evidence, state, undefined, proof?.check);
    if (checked.blockers.length) conflict(checked.blockers.join("; "));
    if (checked.evidenceHash !== preview.evidenceHash)
      conflict(applicationMessage("apiMessage.takeover_evidence_changed_since_preview_dc9a8a9ba4"));
    return this.commit(preview.target, expectedVersion, reportId, correlationId, preview, checked.paths, proof?.replay);
  }

  async rollback(expectedVersion: number, correlationId: string): Promise<TakeoverState> {
    return this.commit("observe", expectedVersion, null, correlationId);
  }

  private async commit(
    target: TakeoverMode,
    expectedVersion: number,
    previewReportId: string | null,
    correlationId: string,
    preview?: Preview,
    paths?: CutoverPathProof,
    replay?: LibraryProbe
  ): Promise<TakeoverState> {
    const transaction = this.db.transaction();
    // PostgreSQL uses a serializable snapshot; SQLite's write transaction fails rather than
    // upgrading a stale read snapshot after another writer commits.
    const serialized =
      this.config?.database.driver === "postgres"
        ? transaction.setIsolationLevel("serializable")
        : transaction;
    return serialized.execute(async (trx) => {
      const before = await trx
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", STATE_KEY)
        .executeTakeFirst();
      const version = before ? (JSON.parse(before.value) as TakeoverState).version : 0;
      if (version !== expectedVersion) conflict(applicationMessage("apiMessage.takeover_state_changed_preview_again_f590f1f59e"));
      if (preview) {
        const currentState = before
          ? (JSON.parse(before.value) as TakeoverState)
          : await new MigrationTakeoverService(trx, this.config).state();
        const checked = await new MigrationTakeoverService(trx, this.config).check(
          target,
          preview.evidence,
          currentState,
          paths,
          replay
        );
        if (checked.blockers.length) conflict(checked.blockers.join("; "));
        if (checked.evidenceHash !== preview.evidenceHash)
          conflict(applicationMessage("apiMessage.takeover_evidence_changed_before_commit_0702b717db"));
      }
      const reportId = randomUUID();
      const updatedAt = nowIso();
      const next: TakeoverState = {
        mode: target,
        version: version + 1,
        updatedAt,
        reportId,
        ...(target === "partial" && preview?.scope ? { scope: preview.scope } : {}),
      };
      if (before) {
        const changed = await trx
          .updateTable("app_settings")
          .set({ value: JSON.stringify(next), updated_at: updatedAt })
          .where("key", "=", STATE_KEY)
          .where("value", "=", before.value)
          .executeTakeFirst();
        if (Number(changed.numUpdatedRows) !== 1)
          conflict(applicationMessage("apiMessage.concurrent_takeover_transition_preview_again_9082c10b3f"));
      } else {
        const inserted = await trx
          .insertInto("app_settings")
          .values({ key: STATE_KEY, value: JSON.stringify(next), updated_at: updatedAt })
          .onConflict((oc) => oc.column("key").doNothing())
          .returning("key")
          .executeTakeFirst();
        if (!inserted) conflict(applicationMessage("apiMessage.concurrent_takeover_transition_preview_again_9082c10b3f"));
      }
      for (const [key, value] of [
        ["runtime.denyAllSideEffects", target === "full" ? "0" : "1"],
        ...(target === "full" ? [] : [["runtime.shadowObserve.since", updatedAt]]),
      ])
        await trx
          .insertInto("app_settings")
          .values({ key: key!, value: value!, updated_at: updatedAt })
          .onConflict((oc) =>
            oc.column("key").doUpdateSet({ value: value!, updated_at: updatedAt })
          )
          .execute();
      // Owner decision 2026-12-16: full takeover ends the source sync and forgets every kept key.
      if (target === "full") await trx.deleteFrom("source_links").execute();
      await trx
        .insertInto("migration_reports")
        .values({
          id: reportId,
          source_app: "mediarr",
          source_version: "takeover-v1",
          source_location: "local control plane",
          mode: "takeover-transition",
          plan: JSON.stringify({
            previous: before ? JSON.parse(before.value) : null,
            next,
            previewReportId,
            correlationId,
            rollback: previewReportId === null,
          }),
          result: JSON.stringify({ status: "applied", mediaMutated: false, donorMutated: false }),
          created_at: updatedAt,
          plan_hash: null,
        })
        .execute();
      return next;
    });
  }
}
