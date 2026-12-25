import { failureText } from "../lib/connection.js";
import { useEffect, useRef, useState } from "react";
import { BackupPolicyPanel } from "../components/BackupPolicyPanel.js";
import { BackupDownloadButton } from "../components/BackupDownloadButton.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { HealthResponse, VersionResponse } from "@mediarr/contracts";
import { api } from "../lib/api.js";
import { OBSERVE_QUERY_KEY, RUNTIME_STATE_STALE_MS, useObserveMode, type ObserveState } from "../lib/observe-mode.js";
import { OffsiteBackupStatus, type OffsiteView } from "../components/OffsiteBackupStatus.js";
import { CompletionMonitorSettings } from "../components/CompletionMonitorSettings.js";
import { ConfigTransfer } from "../components/ConfigTransfer.js";
import { t } from "../i18n/messages.js";
import { formatBytes, formatDateTime } from "../lib/format.js";
import { Button, LedgerRow, PageHeader, SectionLabel, StateChip } from "../components/ui/index.js";
import { UpdateCenter } from "../components/UpdateCenter.js";
import { ResourcePolicyPanel } from "../components/ResourcePolicyPanel.js";
import { TimePreferencesPanel } from "../components/TimePreferencesPanel.js";
import { DeviceSpeedPanel } from "../components/DeviceSpeedPanel.js";
import { ScheduleTimeline } from "../components/ScheduleTimeline.js";
import { AdminSystemDiagnostics } from "../components/SystemDiagnostics.js";
import { SystemLogViewer } from "../components/SystemLogViewer.js";
import { Link, useSearch } from "@tanstack/react-router";
import type { SystemSearch } from "../lib/home-signals.js";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";

export function SystemPage() {
  // SN002: the Start page's health number opens only the checks that fail.
  const search = useSearch({ from: "/system" }) as SystemSearch;
  const onlyFailing = search.checks === "failing";
  const health = useQuery({
    queryKey: ["health"],
    queryFn: () => api<HealthResponse>("/system/health"),
    refetchInterval: 30_000,
  });
  const version = useQuery({
    queryKey: ["version"],
    queryFn: () => api<VersionResponse>("/system/version"),
    staleTime: Infinity,
  });
  const isAdmin = useSession().data?.user.role === "admin";

  return (
    <div className="mx-auto max-w-5xl px-5 pb-16 md:px-8">
      <div id="general" className="scroll-mt-6">
        <PageHeader
          eyebrow={t("systemPage.platformRuntime")}
          title={t("system.title")}
          subtitle={t("systemPage.deploymentProvenanceRuntimeHealthChecks")}
          actions={
            version.data && (
              <span className="text-right text-xs text-ink-2">{t("systemPage.vApi", { version: version.data.version, apiVersion: version.data.apiVersion })}
                <br />
                <a
                  href={version.data.source}
                  className="text-ink-3 underline decoration-rule underline-offset-2 hover:decoration-accent"
                >
                  {version.data.license}
                </a>
              </span>
            )
          }
        />
      </div>

      <section id="build" className="mt-8 scroll-mt-6">
        <SectionLabel>{t("system.build")}</SectionLabel>
        {version.isPending ? (
          <p className="py-3 text-sm text-ink-3">{t("common.loading")}</p>
        ) : version.isError ? (
          <p className="py-3 text-sm text-danger">{t("system.build.error")}</p>
        ) : (
          <BuildProvenance version={version.data} />
        )}
      </section>

      <section id="updates" className="mt-8 scroll-mt-6">
        <SectionLabel>{t("systemPage.updates")}</SectionLabel>
        <div className="mt-2">
          <UpdateCenter />
        </div>
      </section>

      <section id="health" className="mt-8 scroll-mt-6">
        <SectionLabel>{t("system.health")}</SectionLabel>
        {onlyFailing && (
          <p className="flex flex-wrap items-center gap-2 py-1 text-meta text-ink-2">
            {t("systemPage.onlyFailingChecks")}
            <Link to="/system" hash="health" className="text-accent underline">
              {t("systemPage.showAllChecks")}
            </Link>
          </p>
        )}
        {health.isPending ? (
          <p className="py-3 text-sm text-ink-3">{t("common.loading")}</p>
        ) : health.isError ? (
          <p className="py-3 text-sm text-danger">{t("home.health.error")}</p>
        ) : (
          health.data.checks.filter((check) => !onlyFailing || check.status !== "healthy").map((check) => (
            <LedgerRow
              key={check.name}
              state={
                <StateChip
                  tone={
                    check.status === "healthy"
                      ? "success"
                      : check.status === "degraded"
                        ? "warning"
                        : "danger"
                  }
                >
                  {check.status}
                </StateChip>
              }
              metrics={`${check.durationMs}ms`}
            >
              <span className="text-ui">{check.name}</span>
              {check.message && (
                <p className="text-meta text-danger">{check.message}</p>
              )}
            </LedgerRow>
          ))
        )}
        {/* FE077 / FE075: self-test after start and 30-day health history per connection */}
        <AdminSystemDiagnostics />
        <ScheduleTimeline />
      </section>

      <section id="advanced" className="mt-8 scroll-mt-6">
        <SectionLabel>{t("system.resources")}</SectionLabel>
        <ResourcePolicyPanel />
        {isAdmin && (
          <LedgerRow metrics={<a className="underline" href="/api/v1/system/metrics" target="_blank" rel="noopener">{t("system.openLink")}</a>}>
            <span className="text-ui">{t("system.metrics")}</span>
            <p className="text-meta text-ink-3">{t("system.metrics.hint")}</p>
          </LedgerRow>
        )}
        <LedgerRow metrics={<a className="underline" href="/api/v1/openapi.json" target="_blank" rel="noopener">{t("system.openLink")}</a>}>
          <span className="text-ui">{t("system.openapi")}</span>
          <p className="text-meta text-ink-3">{t("system.openapi.hint")}</p>
        </LedgerRow>
        {isAdmin && (
          <LedgerRow metrics={<a className="underline" href="/api/v1/system/support-bundle" download>{t("system.downloadLink")}</a>}>
            <span className="text-ui">{t("system.supportBundle")}</span>
            <p className="text-meta text-ink-3">{t("system.supportBundle.hint")}</p>
          </LedgerRow>
        )}
      </section>

      <SystemLogViewer />

      <BackupsSection />
      <CompletionMonitorSettings />
      <ConfigTransfer />

      {/* AU-I04: time zone, clock and speed are choices of this browser; they no longer open the System page */}
      <section id="this-browser" className="mt-8 scroll-mt-6">
        <SectionLabel>{t("systemPage.thisBrowser")}</SectionLabel>
        <div className="mt-2 space-y-4">
          <TimePreferencesPanel />
          <DeviceSpeedPanel />
        </div>
      </section>
    </div>
  );
}

/**
 * Deployment provenance (P0A): which commit is actually running, when it was built, and whether the
 * database schema matches it. "unknown" is rendered as a visible gap — a deployment whose identity
 * cannot be verified is a finding, not something to hide behind a version string.
 */
function BuildProvenance({ version }: { version: VersionResponse }) {
  const known = version.revision !== "unknown";
  const short = known ? version.revision.slice(0, 12) : version.revision;
  const commitUrl = known
    ? `${version.source.replace(/\/$/, "")}/commit/${version.revision}`
    : null;
  return (
    <div className="mt-2">
      <LedgerRow
        state={
          <StateChip tone={known ? "success" : "warning"}>
            {known ? t("system.build.verified") : t("system.build.unknown")}
          </StateChip>
        }
        metrics={version.revisionSource}
      >
        <span className="text-ui">{t("system.build.revision")}</span>
        <p className="font-mono text-meta text-ink-2">
          {commitUrl ? (
            <a
              href={commitUrl}
              className="underline decoration-rule underline-offset-2 hover:decoration-accent"
              title={version.revision}
            >
              {short}
            </a>
          ) : (
            <span>{short}</span>
          )}
        </p>
      </LedgerRow>
      <LedgerRow metrics={version.buildTime ? formatDateTime(version.buildTime) : "—"}>
        <span className="text-ui">{t("system.build.builtAt")}</span>
      </LedgerRow>
      <LedgerRow
        metrics={`${formatDateTime(version.startedAt)} · ${formatUptime(version.uptimeSeconds)}`}
      >
        <span className="text-ui">{t("system.build.startedAt")}</span>
      </LedgerRow>
      <LedgerRow
        state={
          <StateChip tone={version.runtime.schemaCurrent ? "success" : "danger"}>
            {version.runtime.schemaCurrent
              ? t("system.build.schemaCurrent")
              : t("system.build.schemaStale")}
          </StateChip>
        }
        metrics={version.runtime.schemaVersion}
      >
        <span className="text-ui">{t("system.build.schema")}</span>
        <p className="text-meta text-ink-3">
          {t("systemPage.node", { dbDriver: version.runtime.dbDriver, node: version.runtime.node })}
        </p>
      </LedgerRow>
    </div>
  );
}

function formatUptime(seconds: number): string {
  const d = Math.floor(seconds / 86_400);
  const h = Math.floor((seconds % 86_400) / 3_600);
  const m = Math.floor((seconds % 3_600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

interface BackupRow {
  name: string;
  createdAt: string;
  schemaVersion: string;
  sizeBytes: number;
  /** the Mediarr version that made it (manifest field; older inventories may omit it) */
  appVersion?: string;
}

/** Backups (M15): create, verify, restore-drill — corruption is detectable, restore is proven. */
export function BackupsSection() {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (session.isError) return <div role="alert"><p>{failureText(session.error)}</p><details className="mt-1 text-meta text-ink-3"><summary className="cursor-pointer">{t("pageCrash.details")}</summary><pre className="mt-1 whitespace-pre-wrap break-words">{session.error.message}</pre></details><Button onClick={() => void session.refetch()}>{t("systemPage.retryBackups")}</Button></div>;
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedBackupsSection key={JSON.stringify([...scope, session.data.user.role])} scope={scope} />;
}

function ScopedBackupsSection({ scope }: { scope: readonly [string, boolean] }) {
  const qc = useQueryClient();
  const mode = useObserveMode();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const current = () => alive.current && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const queryKey = ["backups", ...scope, "admin"];
  const [confirmPrune, setConfirmPrune] = useState(false);
  const backups = useQuery({
    queryKey,
    retry: false,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(t("backupAuto.invalidEvidence"));
      const result = await api<{
        driver: string;
        backups: BackupRow[];
        note?: string;
        restorability?: {
          lastAttempt: { backupName: string; ok: boolean; at: string; counts?: Record<string, number> } | null;
          lastRestorable: { backupName: string; ok: boolean; at: string; counts: Record<string, number> } | null;
          newestBackup: string | null;
          newestBackupProven: boolean;
        };
        offsite?: OffsiteView;
      }>("/system/backups", { signal });
      if (!current() || !result || typeof result.driver !== "string" || !Array.isArray(result.backups) ||
        result.backups.some(row => !row || typeof row.name !== "string" || !row.name || !Number.isFinite(Date.parse(row.createdAt)) ||
          typeof row.schemaVersion !== "string" || !Number.isFinite(row.sizeBytes) || row.sizeBytes < 0) ||
        new Set(result.backups.map(row => row.name)).size !== result.backups.length)
        throw new Error(t("backupAuto.invalidEvidence"));
      const evidence = result.restorability;
      const names = new Set(result.backups.map(row => row.name));
      const hasCounts = (counts: Record<string, number> | undefined) => ["users", "movies", "series", "file_assets", "jobs"].every(key =>
        Number.isSafeInteger(counts?.[key]) && counts![key]! >= 0);
      if (evidence && (typeof evidence.newestBackupProven !== "boolean" ||
        [evidence.lastAttempt, evidence.lastRestorable].some(record => record !== null &&
          (!record || typeof record.backupName !== "string" || !record.backupName ||
            !Number.isFinite(Date.parse(record.at)) || typeof record.ok !== "boolean" ||
            (record.ok && !hasCounts(record.counts)))) ||
        (evidence.lastRestorable !== null &&
          (evidence.lastRestorable.ok !== true || !names.has(evidence.lastRestorable.backupName))) ||
        evidence.newestBackup !== (result.backups[0]?.name ?? null) ||
        (evidence.newestBackupProven && ![evidence.lastAttempt, evidence.lastRestorable].some(record => record?.ok === true && record.backupName === evidence.newestBackup))))
        throw new Error(t("backupAuto.invalidEvidence"));
      return result;
    },
  });
  const create = useMutation({
    retry: false,
    mutationFn: async () => {
      if (!current()) throw new Error(t("common.error"));
      const state = qc.getQueryState<ObserveState>(OBSERVE_QUERY_KEY);
      const age = state ? Date.now() - state.dataUpdatedAt : NaN;
      if (!mode.known || state?.status !== "success" || state.isInvalidated ||
          state.data?.observe !== mode.observing || !(age >= 0 && age < RUNTIME_STATE_STALE_MS))
        throw new Error(t("restrictions.inspector.modeUnknown"));
      // Observe permits an isolated recovery snapshot, never a transition or retention pruning.
      const path = mode.observing ? "/migration/takeover/backup" : "/system/backups";
      const result = await api<{ name: string }>(path, { method: "POST" });
      if (typeof result?.name !== "string" || !result.name.trim()) throw new Error(t("backupAuto.invalidEvidence"));
      return result;
    },
    onSettled: () => current() ? qc.invalidateQueries({ queryKey }) : undefined,
    onSuccess: async () => {
      if (!current()) return;
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["system", "updates"] }),
        qc.invalidateQueries({ queryKey: ["migration-takeover"] }),
        qc.invalidateQueries({ queryKey: ["cutover-checklist", scope[0]] }),
      ]);
    },
  });
  const verify = useMutation({
    mutationFn: (name: string) =>
      api<{ ok: boolean; checks: { name: string; ok: boolean; detail?: string }[] }>(
        `/system/backups/${encodeURIComponent(name)}/verify`,
        { method: "POST" }
      ),
  });
  const drill = useMutation({
    onSettled: () => current() ? qc.invalidateQueries({ queryKey }) : undefined,
    mutationFn: (name: string) =>
      api<{ ok: boolean; detail: string; counts: Record<string, number> }>(
        `/system/backups/${encodeURIComponent(name)}/restore-drill`,
        {
          method: "POST",
        }
      ),
  });
  const prune = useMutation({
    mutationFn: () => api<{ removed: number }>("/system/backups/prune", { method: "POST" }),
    onSuccess: () => {
      if (!current()) return;
      setConfirmPrune(false);
      void qc.invalidateQueries({ queryKey: ["system", "updates"] });
    },
    onSettled: () => current() ? qc.invalidateQueries({ queryKey }) : undefined,
  });
  const busy = create.isPending || verify.isPending || drill.isPending || prune.isPending || backups.isFetching || !backups.isSuccess;
  const inventory = backups.isSuccess && !backups.isFetching ? backups.data : undefined;
  const persisted = inventory?.restorability;
  const backupState = (name: string) => {
    const recorded = persisted?.lastAttempt?.backupName === name ? persisted.lastAttempt
      : persisted?.lastRestorable?.backupName === name ? { ...persisted.lastRestorable, ok: true } : null;
    const last = [verify, drill]
      .filter((mutation) => mutation.variables === name)
      .sort((a, b) => b.submittedAt - a.submittedAt)[0];
    if (recorded && (!last || Date.parse(recorded.at) > last.submittedAt))
      return <StateChip tone={recorded.ok ? "success" : "danger"}>{t(recorded.ok ? "system.backups.restorable" : "system.backups.drillFailed")}</StateChip>;
    if (!last) return undefined;
    if (last.isPending) return <StateChip tone="warning">{t("systemPage.checking")}</StateChip>;
    if (last.isError) return <StateChip tone="danger">{t("systemPage.checkFailed")}</StateChip>;
    if (!last.isSuccess) return undefined;
    return (
      <StateChip tone={last.data.ok ? "success" : "danger"}>
        {last === verify
          ? last.data.ok
            ? t("system.backups.verified")
            : t("system.backups.corrupt")
          : last.data.ok
            ? t("system.backups.restorable")
            : t("system.backups.drillFailed")}
      </StateChip>
    );
  };
  return (
    <section id="backup-restore" className="mt-8 scroll-mt-6">
      <SectionLabel>{t("system.backups")}</SectionLabel>
      <p className="py-1 text-ui text-ink-3">{t("systemPage.aRestoreDrillTestsA")}</p>
      <p className="py-1 text-ui text-ink-3">{t("backupAuto.cadence")}</p>
      {(backups.isPending || backups.isFetching) && <p role="status">{t("systemPage.loadingBackups")}</p>}
      {backups.isError && (
        <div role="alert" className="py-2 text-sm text-danger">{t("systemPage.backupInventoryIsUnavailable", { message: backups.error.message })}
          <Button onClick={() => void backups.refetch()} disabled={backups.isFetching}>{t("systemPage.retryBackups")}</Button>
        </div>
      )}
      {inventory?.note && <p className="py-1 text-ui text-ink-3">{inventory.note}</p>}
      {inventory?.restorability && (
        <p
          role="status"
          className={`my-1 border-l-2 py-1 pl-3 text-ui ${
            inventory.restorability.newestBackupProven ? "border-success" : "border-warning"
          }`}
        >
          {inventory.restorability.lastRestorable
            ? t("systemPage.lastKnownRestorableDrilled", { backupName: inventory.restorability.lastRestorable.backupName, formatDateTime: formatDateTime(inventory.restorability.lastRestorable.at) })
            : t("systemPage.noBackupHasBeenProven")}{" "}
          {inventory.restorability.newestBackup &&
            (inventory.restorability.newestBackupProven
              ? t("systemPage.theNewestBackupIsProven")
              : t("systemPage.theNewestBackupHasNot"))}
        </p>
      )}
      <OffsiteBackupStatus
        offsite={inventory?.offsite}
        newestBackup={inventory?.restorability?.newestBackup ?? null}
        disabled={busy}
      />
      <BackupPolicyPanel disabled={busy} />
      <div className="mt-2">
        {inventory?.backups.map((b) => (
          <LedgerRow
            key={b.name}
            state={backupState(b.name)}
            metrics={`${formatBytes(b.sizeBytes)} · ${b.schemaVersion}`}
          >
            <span className="break-all text-meta">{b.name}</span>
            <span className="ml-2 text-meta text-ink-3">{formatDateTime(b.createdAt)}</span>
            {/* ST107: what a backup holds — and what it never holds */}
            <p className="mt-0.5 text-meta text-ink-3">
              {typeof b.appVersion === "string" && b.appVersion
                ? t("st107.contentsVersion", { version: b.appVersion })
                : t("st107.contents")}
            </p>
            {persisted?.lastAttempt?.backupName === b.name && <p className="mt-1 break-words text-meta text-ink-3">
              {t("backupAuto.checkedAt", { at: formatDateTime(persisted.lastAttempt.at) })}
              {persisted.lastAttempt.ok && ["users", "movies", "series", "file_assets", "jobs"].every(key => Number.isSafeInteger(persisted.lastAttempt?.counts?.[key]) && persisted.lastAttempt!.counts![key]! >= 0) && <span className="block">
                {t("backupAuto.counts", { users: persisted.lastAttempt.counts!.users!, movies: persisted.lastAttempt.counts!.movies!, series: persisted.lastAttempt.counts!.series!, files: persisted.lastAttempt.counts!.file_assets!, jobs: persisted.lastAttempt.counts!.jobs! })}
              </span>}
            </p>}
            <span className="ml-auto flex gap-2">
              <Button onClick={() => verify.mutate(b.name)} disabled={busy}>
                {verify.isPending && verify.variables === b.name
                  ? t("systemPage.verifying")
                  : t("system.backups.verify")}
              </Button>
              <Button onClick={() => drill.mutate(b.name)} disabled={busy}>
                {drill.isPending && drill.variables === b.name
                  ? t("systemPage.testingRestore")
                  : t("systemPage.testDisposableRestore")}
              </Button>
              <BackupDownloadButton name={b.name} disabled={busy} />
            </span>
          </LedgerRow>
        ))}
        {inventory?.backups.length === 0 && (
          <p className="py-2 text-ui text-ink-3">{t("system.backups.none")}</p>
        )}
      </div>
      {inventory && ["sqlite", "postgres"].includes(inventory.driver) && (
        <div className="mt-2 flex flex-wrap gap-2">
          <Button onClick={() => create.mutate()} disabled={busy || !mode.known} variant="primary">
            {create.isPending ? t("systemPage.creatingBackup") : t("system.backups.create")}
          </Button>
          <Button
            onClick={() => setConfirmPrune(true)}
            disabled={busy || !mode.mutationsAllowed || inventory.backups.length <= 1}
          >{t("systemPage.pruneOldBackups")}</Button>
        </div>
      )}
      {!mode.known && inventory && <p role="status" className="mt-2 text-sm">{t("restrictions.inspector.modeUnknown")}</p>}
      {confirmPrune && mode.mutationsAllowed && (
        <div className="mt-2 rounded-control border border-rule p-3 text-sm">
          <p>{t("st104.pruneConfirm")}</p>
          <Button onClick={() => prune.mutate()} disabled={busy}>
            {prune.isPending ? t("systemPage.pruning") : t("systemPage.confirmPrune")}
          </Button>
          <Button onClick={() => setConfirmPrune(false)} disabled={busy}>{t("systemPage.cancel")}</Button>
        </div>
      )}
      {(create.isPending || verify.isPending || drill.isPending || prune.isPending) && (
        <p role="status" className="mt-2 text-sm">
          {create.isPending
            ? t("systemPage.creatingBackup")
            : verify.isPending
              ? t("systemPage.verifying2", { variables: verify.variables })
              : drill.isPending
                ? t("systemPage.testingInADisposableDatabase", { variables: drill.variables })
                : t("systemPage.pruningOldBackups")}
        </p>
      )}
      {[
        { action: t("residual.create_backup_85fb48"), mutation: create },
        { action: t("residual.verify_value0_bf5cbf", { value0: verify.variables ?? t("residual.backup_54d00d") }), mutation: verify },
        { action: t("residual.restore_drill_value0_787ce6", { value0: drill.variables ?? t("residual.backup_54d00d") }), mutation: drill },
        { action: t("residual.prune_backups_17d63c"), mutation: prune },
      ].map(
        ({ action, mutation }) =>
          mutation.isError && (
            <p key={action} role="alert" className="mt-2 text-sm text-danger">
              {t("systemPage.failed", { action, message: mutation.error.message })}
            </p>
          )
      )}
      {create.isSuccess && (
        <p role="status" className="mt-2 text-sm">{t("systemPage.backupCreated", { name: create.data.name })}
        </p>
      )}
      {prune.isSuccess && (
        <p role="status" className="mt-2 text-sm">{t("systemPage.prunedOldBackups", { removed: prune.data.removed })}</p>
      )}
      {verify.isSuccess && (
        <div role={verify.data.ok ? "status" : "alert"} className="mt-2 text-sm">
          <p>
            {verify.variables}:{" "}
            {verify.data.ok ? t("systemPage.backupVerificationPassed") : t("systemPage.backupVerificationFailed")}
          </p>
          <ul>
            {verify.data.checks.map((check) => (
              <li key={check.name}>
                {check.name}: {check.ok ? t("systemPage.passed") : t("systemPage.failed2")}
                {check.detail ? ` — ${check.detail}` : ""}
              </li>
            ))}
          </ul>
        </div>
      )}
      {drill.isSuccess && (
        <p role={drill.data.ok ? "status" : "alert"} className="mt-2 text-ui text-ink-2">
          {drill.variables}:{" "}
          {drill.data.ok ? t("systemPage.disposableRestoreTestPassed") : t("systemPage.disposableRestoreTestFailed")}
          {drill.data.detail}
          {drill.data.ok &&
            ` — ${Object.entries(drill.data.counts)
              .map(([k, v]) => `${k}: ${v}`)
              .join(", ")}`}
        </p>
      )}
    </section>
  );
}
