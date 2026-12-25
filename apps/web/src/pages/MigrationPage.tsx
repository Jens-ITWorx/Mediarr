import { LetterboxdImport } from "../components/LetterboxdImport.js";
import { ArrQualityBases } from "../components/ArrQualityBases.js";
import { RadarrLinksRules } from "../components/RadarrLinksRules.js";
import { ArrProfileRoots } from "../components/ArrProfileRoots.js";
import { MigrationRegistrationRoots } from "../components/MigrationRegistrationRoots.js";
import { KeptSources } from "../components/KeptSources.js";
import { Link } from "@tanstack/react-router";
import { statusLabel } from "../lib/status-catalog.js";
import { profileTranslationLines, readNativeQualityPolicy, type ProfileTranslationPayload } from "../lib/arr-profile-translation.js";
import { NativeQualityPolicyReview } from "../components/NativeQualityPolicyReview.js";
import { ArrHistoryImport } from "../components/ArrHistoryImport.js";
import { ArrDiscovery } from "../components/ArrDiscovery.js";
import { ArrBackupMigration } from "../components/ArrBackupMigration.js";
import { ConflictWorklist } from "../components/ConflictWorklist.js";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useSession } from "../auth.js";
import type { EventDto, JobDto } from "@mediarr/contracts";
import { reconciliationReportId } from "../lib/reconciliation-report.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import { Button, DisclosureSection, LedgerRow, PageHeader, SectionLabel, StateChip } from "../components/ui/index.js";
import { consumeSensitiveRequest } from "../lib/issued-token.js";
import { downloadCsv } from "../lib/csv.js";
import { allSonarrHolds, migrationReportCsv } from "../lib/migration-report-csv.js";
import { readSonarrHolds, SonarrReportHolds } from "../components/SonarrReportHolds.js";
import { SonarrReportReview } from "../components/SonarrReportReview.js";
import { validSonarrReportSource } from "../lib/sonarr-report-review.js";
import { TakeoverPanel } from "../components/TakeoverPanel.js";
import {
  CutoverChecklistSection,
  SourceReadinessCards,
  useSourceReadiness,
} from "../components/CutoverReadiness.js";
import { MigrationWizard, useAppSelection } from "../components/MigrationWizard.js";
import { PROWLARR_DEPENDENCY_KEY, ProwlarrDependencyPanel } from "../components/ProwlarrDependency.js";
import { ProwlarrTakeover } from "../components/ProwlarrTakeover.js";
import { ProwlarrCredentials } from "../components/ProwlarrCredentials.js";
import { visibleApps } from "../lib/migration-wizard.js";
import { DownloadAdoptionPanel } from "../components/DownloadAdoptionPanel.js";
import { FormatRepairPanel } from "../components/FormatRepairPanel.js";
import {
  ArrProfileAssignments,
  type ArrProfileAssignment,
  type ArrProfileCandidate,
} from "../components/ArrProfileAssignments.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { migrationPlanKindLabel } from "../lib/subtitle-domain-defaults.js";

interface ArrProfileTargetView {
  id: string;
  name: string;
  revision: string;
  fingerprint: string;
  updatedAt: string;
}

/** A blank key is left out: the server then uses the kept or prepared one. */
function typedKey(data: FormData): { apiKey?: string } {
  const apiKey = String(data.get("apiKey") ?? "").trim();
  return apiKey ? { apiKey } : {};
}

interface PreviewBody {
  app: string;
  url: string;
  apiKey?: string;
  arrSizePolicy?: "native-reviewed";
  arrProfileAssignments?: ArrProfileAssignment[];
  arrPolicyRepair?: true;
}

interface PreviewSecret {
  body: PreviewBody;
  generation: number;
  sourceIdentity: string;
}

interface PreviewMutationResult {
  response: PreviewResponse;
  generation: number;
  sourceIdentity: string;
}

interface PlanItem {
  kind: string;
  name: string;
  action: "create" | "merge" | "skip-exists";
  detail?: string;
  provenance: string;
  payload?: {
    sizeLimits?: Record<
      string,
      { unit: "MiB/min"; min?: number; preferred?: number; max?: number }
    >;
    sizeNotes?: string[];
    /** ST118: the rest of a quality-profile payload, for the translation explanation */
    allowed?: string[];
    qualityGroups?: string[][] | null;
    cutoff?: string | null;
    upgradesAllowed?: boolean;
    minFormatScore?: number;
    cutoffFormatScore?: number | null;
    formatScores?: Record<string, number>;
    translation?: ProfileTranslationPayload["translation"];
    sourceProfile?: {
      key: string;
      app: string;
      location: string;
      sourceId: number;
      fingerprint: string;
    };
    targetProfile?: ArrProfileTargetView;
  };
}
interface PlanNote {
  area: string;
  name: string;
  reason: string;
}
interface Plan {
  source: { app: string; version: string | null; location: string };
  options?: {
    arrSizePolicy?: "native-reviewed";
    arrProfileAssignments?: ArrProfileAssignment[];
    arrPolicyRepair?: true;
  };
  arrProfileCandidates?: ArrProfileCandidate[];
  items: PlanItem[];
  unsupported: PlanNote[];
  conflicts: PlanNote[];
}
interface PreviewResponse {
  reportId: string;
  plan: Plan;
}
interface ApplyResponse extends PreviewResponse {
  backupPath: string | null;
  /** the preview this apply came from (ST122 history import uses it) */
  previewReportId?: string;
  result: {
    created: number;
    merged: number;
    skipped: number;
    failed: { name: string; error: string }[];
  };
}
interface Report {
  id: string;
  sourceApp: string;
  sourceVersion: string | null;
  mode: string;
  createdAt: string;
  result: { created?: number; failed?: unknown[]; status?: string } | null;
}

interface HistoricalReportDetail {
  id: string;
  sourceApp: string;
  mode: string;
  createdAt: string;
  plan: unknown;
  result: unknown;
}

interface ReconcileCounts {
  donorItems: number;
  donorItemsWithFiles: number;
  donorFiles: number;
  matchedIdentity: number;
  verified: number;
  sizeMismatch: number;
  unverifiable: number;
  missingOnDisk: number;
  unmatchedItem: number;
  unmatchedEpisode: number;
  unmatchedTrack: number;
  mediarrOnlyFiles: number;
  markedMissing: number;
}
interface ReconcileChanges {
  assetsCreated: number;
  assetsUpdated: number;
  linksCreated: number;
  representationsFilled: number;
  markedMissing: number;
}
interface ReconcileFinding {
  title: string;
  externalId: string;
  season?: number;
  episodes?: number[];
  donorPath: string;
  mediarrPath?: string;
  reason: string;
}
interface ReconcileReport {
  source?: unknown;
  mode: "preview" | "apply";
  domain: "movie" | "series" | "music";
  counts: ReconcileCounts;
  changes: ReconcileChanges;
  unmountedRoots: string[];
  sonarrIdentity?: { version: 1; retained: number; linked: number; held: number };
  sonarrHeldReasons?: Record<string, number>;
  sonarrHoldIndexVersion?: number;
  sonarrHistoricalAlternates?: number;
  findings: {
    unmatched: ReconcileFinding[];
    missingOnDisk: ReconcileFinding[];
    sizeMismatch: ReconcileFinding[];
    unverifiable: ReconcileFinding[];
    sonarrHeld?: { donorPath: string; reason: string }[];
  };
}

const REPORT_MODE_CHIP: Record<string, { tone: "success" | "info" | "warning"; key: string }> = {
  apply: { tone: "success", key: "migration.modeApply" },
  preview: { tone: "info", key: "migration.modePreview" },
  "files-apply": { tone: "success", key: "migration.modeFilesApply" },
  "files-preview": { tone: "info", key: "migration.modeFilesPreview" },
  "indexers-preview": { tone: "info", key: "migration.modeIndexersPreview" },
  "indexers-apply": { tone: "success", key: "st120.modeIndexersApply" },
};

interface ProwlarrReport {
  /** the Prowlarr address the comparison read (ST120 takeover binds to it) */
  source?: { location: string };
  counts: {
    prowlarr: number;
    prowlarrEnabled: number;
    prowlarrDisabledTemporarily: number;
    mediarr: number;
    matched: number;
    withDifferences: number;
    missingInMediarr: number;
    extraInMediarr: number;
  };
  dependencies?: {
    enabledProxy: number;
    disabledProxy: number;
    enabledOther: number;
    enabledMissing: number;
  };
  matched: {
    prowlarrId: number;
    name: string;
    route?: "proxy" | "unverified";
    mediarrState: string | null;
    prowlarr: {
      enable: boolean;
      protocol: string;
      privacy: string | null;
      priority: number;
      tags: string[];
      status: { disabledTill: string | null; mostRecentFailure: string | null } | null;
    };
    diffs: {
      field: string;
      mediarr: string | number | boolean;
      prowlarr: string | number | boolean;
    }[];
  }[];
  missingInMediarr: {
    prowlarrId: number;
    name: string;
    enable: boolean;
    protocol: string;
    privacy: string | null;
    priority?: number;
    supportsSearch?: boolean;
    reason: string;
  }[];
  extraInMediarr: { name: string; url: string; reason: string }[];
}

/** P0F slice 2 — Prowlarr comparison: report only, never a change on either side. */
function ProwlarrCompareSection() {
  const qc = useQueryClient();
  const secret = useRef<{ url: string; apiKey?: string } | null>(null);
  const compare = useMutation({
    mutationFn: () =>
      consumeSensitiveRequest(secret, (body) =>
        api<{ reportId: string; report: ProwlarrReport }>("/migration/prowlarr/reconcile", {
          method: "POST",
          body: JSON.stringify(body),
        })
      ),
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: ["migration-reports"] }),
        qc.invalidateQueries({ queryKey: [...PROWLARR_DEPENDENCY_KEY] }),
      ]),
  });
  const r = compare.data?.report;
  return (
    <section id="migration-prowlarr" className="mt-10 scroll-mt-6">
      <SectionLabel>{t("migration.prowlarr")}</SectionLabel>
      <p className="py-1 text-ui text-ink-3">{t("migration.prowlarr.hint")} {t("migrationPage.keyMayBeBlank")}</p>
      <form
        className="flex flex-wrap items-center gap-2 py-3"
        onSubmit={(e: FormEvent<HTMLFormElement>) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          const url = String(data.get("url") ?? "").trim();
          const apiKey = String(data.get("apiKey") ?? "").trim();
          if (!url) return;
          secret.current = { url, ...(apiKey ? { apiKey } : {}) };
          compare.mutate();
          e.currentTarget.reset();
        }}
      >
        <input
          name="url"
          placeholder="http://host:9696"
          aria-label={t("migrationPage.prowlarrUrl")}
          className="w-64 rounded-control border border-rule bg-interactive px-3 py-2 text-ui"
        />
        <input
          name="apiKey"
          type="password"
          autoComplete="off"
          placeholder={t("migrationPage.apiKey")}
          aria-label={t("migrationPage.prowlarrApiKey")}
          className="w-64 rounded-control border border-rule bg-interactive px-3 py-2 text-ui"
        />
        <Button type="submit" variant="primary" aria-busy={compare.isPending} disabled={compare.isPending}>
          {t("migration.prowlarr.compare") + (compare.isPending ? ` · ${t("common.loading")}` : "")}
        </Button>
      </form>
      {compare.error && (
        <p
          className="mt-2 border-l-4 border-danger bg-danger/10 px-3 py-2 text-ui"
          role="alert"
        >
          {compare.error instanceof Error ? compare.error.message : String(compare.error)}
        </p>
      )}
      {r && <ProwlarrReportView report={r} />}
      {/* ST120: take over indexers that exist only in Prowlarr (opt-in, reviewed, guarded) */}
      {r && compare.data && r.source?.location ? (
        <ProwlarrTakeover
          key={compare.data.reportId}
          reportId={compare.data.reportId}
          location={r.source.location}
          missing={r.missingInMediarr}
        />
      ) : null}
      {/* ST043: what still depends on Prowlarr, from the saved reports (read-only) */}
      <ProwlarrCredentials />
      <ProwlarrDependencyPanel heading="h3" />
    </section>
  );
}

/**
 * File-truth reconciliation (P0C). Deliberately its own form: it is the step that turns a migrated
 * title into a migrated library, and the operator must see — before applying — which files were
 * verified, which are missing, and which could not be checked because a root is not mounted.
 */
function FileReconcileSection({ allowReview }: { allowReview: boolean }) {
  const qc = useQueryClient();
  const [sourceApp, setSourceApp] = useState("radarr");
  const [mappingError, setMappingError] = useState<string | null>(null);
  const sourceHints =
    sourceApp === "sonarr"
      ? { url: "http://host:8989", path: "/Series" }
      : sourceApp === "lidarr"
        ? { url: "http://host:8686", path: "/media" }
        : { url: "http://host:7878", path: "/Films" };
  const secret = useRef<{
    app: string;
    url: string;
    apiKey?: string;
    mode: string;
    pathMappings: { from: string; to: string }[];
  } | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [mode, setMode] = useState<"preview" | "apply">("preview");
  const applyLabel = sourceApp === "sonarr" ? "migration.files.sonarrSave" : "migration.files.apply";
  const submitLabel = t(mode === "apply" ? applyLabel : "migration.files.preview");
  const enqueue = useMutation({
    mutationFn: () =>
      consumeSensitiveRequest(secret, (body) =>
        api<{ jobId: string; mode: "preview" | "apply" }>("/migration/arr/files/reconcile", {
          method: "POST",
          body: JSON.stringify(body),
        })
      ),
    onSuccess: (data) => {
      setJobId(data.jobId);
    },
  });
  const job = useQuery({
    queryKey: ["job", jobId],
    queryFn: () => api<JobDto>(`/jobs/${jobId}`),
    enabled: jobId != null,
    refetchInterval: (q) => {
      const s = q.state.data?.status;
      return s === "succeeded" || s === "failed" || s === "cancelled" ? false : 1000;
    },
  });
  const finished = job.data?.status === "succeeded";
  useEffect(() => {
    if (!finished) return;
    void qc.invalidateQueries({ queryKey: ["migration-reports"] });
    void qc.invalidateQueries({ queryKey: ["movies"] });
    void qc.invalidateQueries({ queryKey: ["series"] });
  }, [finished, jobId, qc]);
  const completion = useQuery({
    queryKey: ["reconciliation-completion", jobId, job.data?.correlationId],
    queryFn: () =>
      api<{ events: EventDto[] }>(
        `/events?type=library.reconciled&correlationId=${encodeURIComponent(job.data!.correlationId)}`
      ),
    enabled: finished && !!job.data?.correlationId,
  });
  const reportId = reconciliationReportId(completion.data?.events ?? [], jobId);
  const detail = useQuery({
    queryKey: ["migration-report", reportId],
    queryFn: () => api<{ plan: ReconcileReport }>(`/migration/reports/${reportId}`),
    enabled: reportId != null,
  });
  const report = detail.data?.plan;

  return (
    <section id="migration-files" className="mt-10 scroll-mt-6">
      <SectionLabel>{t("migration.files")}</SectionLabel>
      <p className="py-1 text-ui text-ink-3">
        {t(sourceApp === "sonarr" ? "migration.files.sonarrProofOnly" : "migration.files.hint")}
      </p>
      <p className="text-ui text-ink-3">{t("migrationPage.pathMappingsAreOptionalLeave")} {t("migrationPage.keyMayBeBlank")}</p>
      <form
        key={sourceApp}
        className="flex flex-wrap items-center gap-2 py-3"
        onSubmit={(e: FormEvent<HTMLFormElement>) => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          const from = String(data.get("from") ?? "").trim();
          const to = String(data.get("to") ?? "").trim();
          const body = {
            app: String(data.get("app")),
            url: String(data.get("url") ?? "").trim(),
            ...typedKey(data),
            mode,
            pathMappings: from && to ? [{ from, to }] : [],
          };
          if (!body.url) return;
          if (!!from !== !!to) {
            setMappingError(
              t("migrationPage.enterBothPathPrefixesOr")
            );
            return;
          }
          setMappingError(null);
          secret.current = body;
          setJobId(null);
          enqueue.mutate();
          void qc.invalidateQueries({ queryKey: ["migration-reports"] });
          const keyInput = e.currentTarget.elements.namedItem("apiKey");
          if (keyInput instanceof HTMLInputElement) keyInput.value = "";
        }}
      >
        <select
          name="app"
          value={sourceApp}
          onChange={(event) => {
            setSourceApp(event.target.value);
            setMappingError(null);
            setMode("preview");
          }}
          aria-label={t("migration.app")}
          className="rounded-panel border border-rule bg-interactive px-3 py-2 text-ui"
        >
          <option value="radarr">{t("migrationPage.radarr")}</option>
          <option value="sonarr">{t("migrationPage.sonarr")}</option>
          <option value="lidarr">{t("migrationPage.lidarr")}</option>
        </select>
        <input
          name="url"
          placeholder={sourceHints.url}
          aria-label={t("migrationPage.url")}
          className="w-56 rounded-panel border border-rule bg-interactive px-3 py-2 text-ui"
        />
        <input
          name="apiKey"
          type="password"
          autoComplete="off"
          placeholder={t("migrationPage.apiKey")}
          aria-label={t("migrationPage.apiKey")}
          className="w-56 rounded-panel border border-rule bg-interactive px-3 py-2 text-ui"
        />
        <select
          name="mode"
          value={mode}
          onChange={(event) => setMode(event.target.value as "preview" | "apply")}
          aria-label={t("migration.files.mode")}
          className="rounded-panel border border-rule bg-interactive px-3 py-2 text-ui"
        >
          <option value="preview">{t("migration.files.preview")}</option>
          <option value="apply">{t(applyLabel)}</option>
        </select>
        <input
          name="from"
          placeholder={sourceHints.path}
          aria-label={t("migration.files.from")}
          className="w-40 rounded-panel border border-rule bg-interactive px-3 py-2 text-ui"
        />
        <span aria-hidden="true" className="text-ink-3">
          →
        </span>
        <input
          name="to"
          placeholder={sourceHints.path}
          aria-label={t("migration.files.to")}
          className="w-40 rounded-panel border border-rule bg-interactive px-3 py-2 text-ui"
        />
        <Button type="submit" variant="primary" aria-busy={enqueue.isPending} disabled={enqueue.isPending}>
          {enqueue.isPending ? `${submitLabel} · ${t("common.loading")}` : submitLabel}
        </Button>
      </form>
      {mappingError && (
        <p role="alert" className="text-danger">
          {mappingError}
        </p>
      )}
      {enqueue.error && (
        <p
          className="mt-2 border-l-4 border-danger bg-danger/10 px-3 py-2 text-ui"
          role="alert"
        >
          {enqueue.error instanceof Error ? enqueue.error.message : String(enqueue.error)}
        </p>
      )}
      {jobId && job.data && (
        <p className="mt-2 text-ui text-ink-2" role="status" aria-live="polite">
          {job.data.status === "succeeded"
            ? t("migration.files.done")
            : job.data.status === "failed"
              ? `${t("migration.files.failed")}: ${job.data.error?.message ?? ""}`
              : job.data.status === "queued"
                ? t("migration.files.queued")
                : `${t("migration.files.running")} ${job.data.phase ?? ""} ${job.data.progressCurrent != null ? `${job.data.progressCurrent}/${job.data.progressTotal ?? "?"}` : ""}`}
        </p>
      )}
      {report && reportId && <ReconcileReportView key={reportId} reportId={reportId} report={report} allowReview={allowReview} />}
    </section>
  );
}

function ProwlarrReportView({ report }: { report: ProwlarrReport }) {
  const dependencies = report.dependencies;
  const counts = dependencies ? [
    [dependencies.enabledProxy, "migration.prowlarr.dependencyEnabled"],
    [dependencies.disabledProxy, "migration.prowlarr.dependencyDisabled"],
    [dependencies.enabledOther, "migration.prowlarr.dependencyOther"],
    [dependencies.enabledMissing, "migration.prowlarr.dependencyMissing"],
  ] as const : null;
  const hasRouteEvidence = counts && counts.every(([count]) => Number.isSafeInteger(count) && count >= 0);
  return (
    <div className="mt-3">
      <LedgerRow
        state={<StateChip tone="info">{report.counts.prowlarr}</StateChip>}
        metrics={t("residual.value0_enabled_value1_value2_mediarr_value3_bc3dc7", { value0: report.counts.prowlarrEnabled, value1: report.counts.prowlarrDisabledTemporarily, value2: t("migration.prowlarr.disabledTemporarily"), value3: report.counts.mediarr })}
      >
        <span className="text-label uppercase tracking-label">{t("migrationPage.prowlarr")}</span>
      </LedgerRow>
      <LedgerRow
        state={<StateChip tone="success">{report.counts.matched}</StateChip>}
        metrics={`${report.counts.withDifferences} ${t("migration.prowlarr.differences")}`}
      >
        <span className="text-ui">{t("migration.prowlarr.matched")}</span>
      </LedgerRow>
      <LedgerRow
        state={
          <StateChip tone={report.counts.missingInMediarr > 0 ? "warning" : "neutral"}>
            {report.counts.missingInMediarr}
          </StateChip>
        }
      >
        <span className="text-ui">{t("migration.prowlarr.missing")}</span>
      </LedgerRow>
      <LedgerRow
        state={
          <StateChip tone={report.counts.extraInMediarr > 0 ? "warning" : "neutral"}>
            {report.counts.extraInMediarr}
          </StateChip>
        }
      >
        <span className="text-ui">{t("migration.prowlarr.extra")}</span>
      </LedgerRow>
      <section className="mt-4 text-ui" aria-label={t("migration.prowlarr.dependencies")}>
        <p className="font-medium">{t("migration.prowlarr.dependencies")}</p>
        {hasRouteEvidence ? (
          <>
            <dl className="mt-2 space-y-1">
              {counts.map(([count, label]) => (
                <div className="flex items-start justify-between gap-3" key={label}>
                  <dt className="text-ink-2">{t(label)}</dt><dd className="tabular-nums">{count}</dd>
                </div>
              ))}
            </dl>
            <p className="mt-2 text-ink-2">{t("migration.prowlarr.dependencyLimit")}</p>
          </>
        ) : <p className="mt-2 text-ink-2">{t("migration.prowlarr.dependencyUnavailable")}</p>}
      </section>
      <ul className="mt-2 max-h-72 space-y-1 overflow-auto text-meta">
        {report.matched.map((match) => {
          const coolingOff = match.prowlarr.status?.disabledTill;
          const delayed = coolingOff && Date.parse(coolingOff) > Date.now();
          const route = hasRouteEvidence ? match.route : undefined;
          const warning = match.diffs.length > 0 || delayed || route === "unverified";
          if (!warning && route !== "proxy") return null;
          return (
            <li
              key={`m-${match.prowlarrId}`}
              className={warning ? "border-l-4 border-warning bg-warning/10 px-3 py-1" : "border-l-4 border-rule bg-interactive px-3 py-1"}
            >
              <span className="font-medium text-ink-2">{match.name}</span>
              <span className="ml-1 text-meta text-ink-3">{t("migrationPage.mediarr", { prowlarrId: match.prowlarrId, protocol: statusLabel(match.prowlarr.protocol), privacy: statusLabel(match.prowlarr.privacy ?? "?"), mediarrState: statusLabel(match.mediarrState ?? "?") })}
              </span>
              {(route === "proxy" || route === "unverified") && (
                <span className="ml-2 text-meta">{t(route === "proxy"
                  ? "migration.prowlarr.routeProxy" : "migration.prowlarr.routeUnverified")}</span>
              )}
              {match.diffs.map((diff) => (
                <span key={diff.field} className="ml-2 text-meta">
                  {diff.field}: {String(diff.mediarr)} → {String(diff.prowlarr)}
                </span>
              ))}
              {delayed && (
                <span className="ml-2 text-meta text-warning">{t("migrationPage.coolingOffUntil", { formatDateTime: formatDateTime(coolingOff) })}</span>
              )}
            </li>
          );
        })}
        {report.missingInMediarr.map((missing) => (
          <li
            key={`p-${missing.prowlarrId}`}
            className="border-l-4 border-rule bg-interactive px-3 py-1"
          >
            <span className="font-medium text-ink-2">{missing.name}</span>
            <span className="ml-1 text-meta text-ink-3">
              #{missing.prowlarrId} · {missing.protocol} · {missing.privacy ?? "?"} ·{" "}
              {missing.enable ? t("migrationPage.enabled") : t("migrationPage.disabled")}
            </span>
            <span className="ml-2 text-ink-3">— {missing.reason}</span>
          </li>
        ))}
        {report.extraInMediarr.map((extra) => (
          <li key={`x-${extra.url}`} className="border-l-4 border-rule bg-interactive px-3 py-1">
            <span className="font-medium text-ink-2">{extra.name}</span>
            <span className="ml-2 text-ink-3">— {extra.reason}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const SONARR_IDENTITY_HOLD = "episode-identity-unverified";

function sonarrHoldReasonLabel(reason: string) {
  switch (reason) {
    case SONARR_IDENTITY_HOLD:
      return t("migration.files.sonarrHoldIdentity");
    case "sonarr-retained-file-evidence-changed":
      return t("migration.files.sonarrHoldEvidenceChanged");
    case "sonarr-link-requires-review":
      return t("migration.files.sonarrHoldLinkReview");
    case "local-file-owner-conflict":
      return t("migration.files.sonarrHoldOwnerConflict");
    case "provider-review-refused":
      return t("migration.files.sonarrHoldProviderRefused");
    case "donor-episode-unassigned":
      return t("migration.files.holdUnassigned");
    default:
      return t("migration.files.sonarrHoldOther", { reason });
  }
}

function ReconcileReportView({ report, reportId, allowReview }: {
  report: ReconcileReport;
  reportId: string;
  allowReview: boolean;
}) {
  const reviewUrl = allowReview ? validSonarrReportSource(report.source) : null;
  const sonarrIdentity = report.sonarrIdentity?.version === 1 ? report.sonarrIdentity : undefined;
  const sonarrHeldReasons = Object.entries(report.sonarrHeldReasons ?? {})
    .filter(([, count]) => Number.isSafeInteger(count) && count > 0)
    .sort(([, a], [, b]) => b - a);
  const sonarrHeldSamples = report.findings.sonarrHeld ?? [];
  const indexed = report.sonarrHoldIndexVersion === 1;
  const download = useMutation({
    mutationFn: async () => {
      const holds = indexed && sonarrIdentity?.held
        ? await allSonarrHolds(sonarrIdentity.held, after => readSonarrHolds(reportId, after))
        : sonarrHeldSamples;
      return migrationReportCsv({ ...report, findings: { ...report.findings, sonarrHeld: holds } });
    },
  });
  const sonarrHeld = [
    ...sonarrHeldSamples.filter(({ reason }) => reason === SONARR_IDENTITY_HOLD),
    ...sonarrHeldSamples.filter(({ reason }) => reason !== SONARR_IDENTITY_HOLD),
  ].slice(0, 50);
  return (
    <div className="mt-3">
      {/* ST121: the whole report, every finding included, as a CSV file */}
      <div className="mb-2 flex justify-end">
        <Button
          variant="secondary"
          disabled={download.isPending}
          onClick={() => download.mutate(undefined, {
            onSuccess: csv => downloadCsv(`mediarr-migration-${report.domain}-${report.mode}.csv`, csv),
          })}
        >
          {t("migrationCsv.download")}
        </Button>
      </div>
      {download.isError && <p role="alert" className="text-ui text-danger">{t("migration.files.exportError")}</p>}
      <LedgerRow
        state={
          <StateChip tone={report.mode === "apply" ? "success" : "info"}>
            {report.mode.toUpperCase()}
          </StateChip>
        }
        metrics={t("residual.value0_donor_files_value1_items_2d11b9", { value0: report.counts.donorFiles, value1: report.counts.donorItems })}
      >
        <span className="text-label uppercase tracking-label">{report.domain}</span>
      </LedgerRow>
      <LedgerRow
        state={<StateChip tone="success">{report.counts.verified}</StateChip>}
        metrics={`${report.counts.sizeMismatch} ${t("migration.files.sizeMismatch")}`}
      >
        <span className="text-ui">{t("migration.files.verified")}</span>
      </LedgerRow>
      <LedgerRow
        state={
          <StateChip tone={report.counts.missingOnDisk > 0 ? "warning" : "neutral"}>
            {report.counts.missingOnDisk}
          </StateChip>
        }
      >
        <span className="text-ui">{t("migration.files.missing")}</span>
      </LedgerRow>
      <LedgerRow
        state={
          <StateChip tone={report.counts.unverifiable > 0 ? "warning" : "neutral"}>
            {report.counts.unverifiable}
          </StateChip>
        }
        metrics={report.unmountedRoots.join(", ")}
      >
        <span className="text-ui">{t("migration.files.unverifiable")}</span>
      </LedgerRow>
      <LedgerRow
        state={
          <StateChip
            tone={
              report.counts.unmatchedItem +
                report.counts.unmatchedEpisode +
                report.counts.unmatchedTrack >
              0
                ? "warning"
                : "neutral"
            }
          >
            {report.counts.unmatchedItem +
              report.counts.unmatchedEpisode +
              report.counts.unmatchedTrack}
          </StateChip>
        }
      >
        <span className="text-ui">{t("migration.files.unmatched")}</span>
      </LedgerRow>
      {sonarrIdentity ? (
        <>
          <LedgerRow
            state={
              <StateChip tone={sonarrIdentity.held > 0 ? "warning" : "neutral"}>
                {t("migration.files.sonarrHeld", { count: sonarrIdentity.held })}
              </StateChip>
            }
            metrics={t("migration.files.sonarrIdentityCounts", {
              retained: sonarrIdentity.retained,
              linked: sonarrIdentity.linked,
            })}
          >
            <span className="text-ui">{t("migration.files.sonarrIdentity")}</span>
          </LedgerRow>
          <p className="mt-2 text-ui text-ink-3">{t("migration.files.sonarrProofOnly")}</p>
          {!!report.sonarrHistoricalAlternates && <p className="mt-2 text-ui text-ink-2">
            {t("migration.files.historicalAlternates", { count: report.sonarrHistoricalAlternates })}
          </p>}
          {sonarrIdentity.held > 0 && (
            <p role="alert" className="mt-2 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui">
              {t("migration.files.sonarrFullBlocked")}
            </p>
          )}
          {sonarrHeldReasons.length > 0 && (
            <div className="mt-3">
              <SectionLabel>{t("migration.files.sonarrHeldReasons")}</SectionLabel>
              <dl className="divide-y divide-rule text-ui">
                {sonarrHeldReasons.map(([reason, count]) => (
                  <div key={reason} className="flex items-start justify-between gap-3 py-2">
                    <dt className="min-w-0 break-words text-ink-2">{sonarrHoldReasonLabel(reason)}</dt>
                    <dd className="shrink-0 tabular-nums">{count}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
          {indexed && sonarrIdentity.held > 0 && (reviewUrl
            ? <SonarrReportReview key={reportId} url={reviewUrl} reportId={reportId}
                reasons={sonarrHeldReasons} total={sonarrIdentity.held} label={sonarrHoldReasonLabel} />
            : <SonarrReportHolds key={reportId} reportId={reportId}
                reasons={sonarrHeldReasons} total={sonarrIdentity.held} label={sonarrHoldReasonLabel} />)}
          {!indexed && sonarrIdentity.held > sonarrHeldSamples.length && <p className="mt-2 text-ui text-ink-2">
            {t("migration.files.legacyHoldSample", { saved: sonarrHeldSamples.length, total: sonarrIdentity.held })}
          </p>}
          {!indexed && sonarrHeld.length > 0 && (
            <div className="mt-3">
              <SectionLabel>{t("migration.files.sonarrHeldSample")}</SectionLabel>
              <ul
                aria-label={t("migration.files.sonarrHeldSample")}
                tabIndex={0}
                className="mt-1 max-h-64 overflow-auto text-meta focus-visible:outline-2 focus-visible:outline-info"
              >
                {sonarrHeld.map(({ donorPath, reason }, index) => (
                  <li key={index} className="border-l-4 border-warning bg-warning/10 px-3 py-1">
                    <span className="text-ink-3" title={reason}>{sonarrHoldReasonLabel(reason)}</span>
                    <span className="block break-all font-mono text-ink-3">{donorPath}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      ) : (
        <LedgerRow
          state={
            <StateChip
              tone={
                report.changes.linksCreated > 0
                  ? report.mode === "apply"
                    ? "success"
                    : "info"
                  : "neutral"
              }
            >
              {report.changes.linksCreated}
            </StateChip>
          }
          metrics={`${report.changes.assetsCreated}+${report.changes.assetsUpdated} ${t("migration.files.assets")} · ${report.changes.representationsFilled} ${t("migration.files.reps")} · ${report.changes.markedMissing} ${t("migration.files.markedMissing")}`}
        >
          <span className="text-ui">{t("migration.files.linked")}</span>
        </LedgerRow>
      )}
      {(["unmatched", "missingOnDisk", "unverifiable", "sizeMismatch"] as const)
        .filter((kind) => report.findings[kind].length > 0)
        .map((kind) => (
          <div key={kind} className="mt-3">
            <SectionLabel>
              {t("migration.files.findings")} · {kind}
            </SectionLabel>
            <ul className="mt-1 max-h-64 overflow-auto text-meta">
              {report.findings[kind].slice(0, 50).map((finding, index) => (
                <li
                  key={`${kind}-${index}`}
                  className="border-l-4 border-warning bg-warning/10 px-3 py-1"
                >
                  <span className="font-medium text-ink-2">{finding.title}</span>
                  {finding.season != null && (
                    <span className="ml-1 text-meta">
                      S{String(finding.season).padStart(2, "0")}
                      {finding.episodes?.length
                        ? `E${finding.episodes.map((episode) => String(episode).padStart(2, "0")).join("-")}`
                        : ""}
                    </span>
                  )}
                  <span className="ml-1 text-ink-3">— {finding.reason}</span>
                  <span className="ml-1 block font-mono text-meta text-ink-3">
                    {finding.mediarrPath ?? finding.donorPath}
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ))}
    </div>
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value != null && !Array.isArray(value);
}

function hasNumber(record: Record<string, unknown>, field: string): boolean {
  return typeof record[field] === "number";
}

function isReconcileReport(value: unknown): value is ReconcileReport {
  if (!isRecord(value)) return false;
  return (
    (value.mode === "preview" || value.mode === "apply") &&
    (value.domain === "movie" || value.domain === "series" || value.domain === "music") &&
    isRecord(value.counts) &&
    isRecord(value.changes) &&
    isRecord(value.findings) &&
    Array.isArray(value.unmountedRoots)
  );
}

function isProwlarrReport(value: unknown): value is ProwlarrReport {
  if (!isRecord(value) || !isRecord(value.counts)) return false;
  return (
    hasNumber(value.counts, "prowlarr") &&
    hasNumber(value.counts, "matched") &&
    Array.isArray(value.matched) &&
    Array.isArray(value.missingInMediarr) &&
    Array.isArray(value.extraInMediarr)
  );
}

function isPlan(value: unknown): value is Plan {
  if (!isRecord(value)) return false;
  return (
    isRecord(value.source) &&
    Array.isArray(value.items) &&
    Array.isArray(value.unsupported) &&
    Array.isArray(value.conflicts)
  );
}

function SavedPayloadView({ payload }: { payload: unknown }) {
  const serialized = JSON.stringify(payload, null, 2) ?? "null";
  const maxLength = 16_000;
  const truncated = serialized.length > maxLength;
  return (
    <div className="mt-3">
      <p className="text-ui text-ink-2">{t("migration.reports.savedPayloadHint")}</p>
      <details className="mt-2 rounded-control border border-rule p-3">
        <summary className="cursor-pointer text-ui font-medium">
          {t("migration.reports.savedPayload")}
        </summary>
        <pre className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap break-words text-meta text-ink-2">
          {truncated ? `${serialized.slice(0, maxLength)}\n…` : serialized}
        </pre>
      </details>
      {truncated && (
        <p className="mt-2 text-meta text-ink-3">{t("migration.reports.payloadTruncated")}</p>
      )}
    </div>
  );
}

function MigrationReportContents({ report, allowReview }: { report: HistoricalReportDetail; allowReview: boolean }) {
  if (isReconcileReport(report.plan)) return <ReconcileReportView key={report.id} reportId={report.id}
    report={report.plan} allowReview={allowReview && report.sourceApp === "sonarr"} />;
  if (isProwlarrReport(report.plan)) return <ProwlarrReportView report={report.plan} />;
  if (isPlan(report.plan)) return <PlanView plan={report.plan} />;
  return <SavedPayloadView payload={report.plan} />;
}

export function HistoricalMigrationReportDetails({ reportId, allowReview = false }: {
  reportId: string;
  allowReview?: boolean;
}) {
  const detail = useQuery({
    queryKey: ["migration-report", reportId],
    queryFn: () =>
      api<HistoricalReportDetail>(`/migration/reports/${encodeURIComponent(reportId)}`),
  });
  const panelId = `migration-report-${reportId}`;

  if (detail.isPending) {
    return (
      <p id={panelId} className="mt-3 text-ui text-ink-2" role="status" aria-live="polite">
        {t("migration.reports.loadingDetails")}
      </p>
    );
  }
  if (detail.isError) {
    return (
      <div
        id={panelId}
        className="mt-3 border-l-4 border-danger bg-danger/10 px-3 py-2 text-ui"
        role="alert"
      >
        <p>{t("migration.reports.loadError")}</p>
        <Button className="mt-2" variant="secondary" onClick={() => void detail.refetch()}>
          {t("migration.reports.retryDetail")}
        </Button>
      </div>
    );
  }
  if (!detail.data) return null;

  return (
    <section
      id={panelId}
      className="mt-4 border-l-4 border-info bg-info/5 px-4 py-3"
      aria-label={t("migration.reports.details")}
    >
      <SectionLabel>{t("migration.reports.details")}</SectionLabel>
      <p className="text-ui text-ink-2">
        {detail.data.sourceApp} · {detail.data.mode.replaceAll("-", " ")} ·{" "}
        {formatDateTime(detail.data.createdAt)}
      </p>
      <MigrationReportContents report={detail.data} allowReview={allowReview} />
    </section>
  );
}

export function MigrationReportsSection({ selectedReport, onSelectReport, allowReview = false }: {
  allowReview?: boolean;
  selectedReport: { id: string } | null;
  onSelectReport: (reportId: string | null) => void;
}) {
  const reports = useQuery({
    queryKey: ["migration-reports"],
    queryFn: () => api<{ reports: Report[] }>("/migration/reports"),
  });
  const detailsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selectedReport) detailsRef.current?.focus();
  }, [selectedReport]);

  return (
    <section className="mt-10">
      <SectionLabel>{t("migration.reports")}</SectionLabel>
      {reports.isPending && (
        <p className="py-3 text-ui text-ink-3" role="status" aria-live="polite">
          {t("migration.reports.loading")}
        </p>
      )}
      {reports.isError && (
        <div className="border-l-4 border-danger bg-danger/10 px-3 py-2 text-ui" role="alert">
          <p>{t("migration.reports.error")}</p>
          <Button className="mt-2" variant="secondary" onClick={() => void reports.refetch()}>
            {t("migration.reports.retry")}
          </Button>
        </div>
      )}
      {reports.data && (
        <div className="mt-2">
          {reports.data.reports.map((report) => {
            const selected = selectedReport?.id === report.id;
            return (
              <LedgerRow
                key={report.id}
                state={
                  <StateChip
                    tone={(REPORT_MODE_CHIP[report.mode] ?? REPORT_MODE_CHIP.preview!).tone}
                  >
                    {REPORT_MODE_CHIP[report.mode]
                      ? t(REPORT_MODE_CHIP[report.mode]!.key as never)
                      : report.mode.replaceAll("-", " ")}
                  </StateChip>
                }
                metrics={
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    {typeof report.result?.created === "number" && (
                      <span>+{report.result.created}</span>
                    )}
                    {typeof report.result?.created !== "number" && report.result?.status && (
                      <span>{report.result.status}</span>
                    )}
                    <Button
                      aria-controls={`migration-report-${report.id}`}
                      aria-expanded={selected}
                      variant="secondary"
                      onClick={() => onSelectReport(selected ? null : report.id)}
                    >
                      {t(selected ? "migration.reports.hide" : "migration.reports.inspect")}
                    </Button>
                  </div>
                }
              >
                <span className="text-label uppercase tracking-label">
                  {report.sourceApp}
                </span>
                <span className="ml-2 text-ui text-ink-2">{report.sourceVersion ?? ""}</span>
                <span className="ml-2 text-meta text-ink-3">
                  {formatDateTime(report.createdAt)}
                </span>
              </LedgerRow>
            );
          })}
          {reports.data.reports.length === 0 && (
            <p className="py-3 text-ui text-ink-3">{t("migration.none")}</p>
          )}
        </div>
      )}
      <div id="migration-report-detail" ref={detailsRef} tabIndex={-1} className="scroll-mt-6">
        {selectedReport && <HistoricalMigrationReportDetails reportId={selectedReport.id} allowReview={allowReview} />}
      </div>
    </section>
  );
}

const APPS = ["radarr", "sonarr", "lidarr", "readarr", "prowlarr", "bazarr", "mylar"] as const;

const ACTION_TONE = { create: "success", merge: "info", "skip-exists": "neutral" } as const;

function PlanView({ plan, reportId }: { plan: Plan; reportId?: string }) {
  const counts = new Map<string, { create: number; merge: number; skip: number }>();
  for (const item of plan.items) {
    const entry = counts.get(item.kind) ?? { create: 0, merge: 0, skip: 0 };
    if (item.action === "create") entry.create += 1;
    else if (item.action === "merge") entry.merge += 1;
    else entry.skip += 1;
    counts.set(item.kind, entry);
  }
  return (
    <div className="mt-4">
      <SectionLabel>{t("migration.plan")}</SectionLabel>
      {[...counts.entries()].map(([kind, c]) => (
        <LedgerRow
          key={kind}
          state={
            c.create + c.merge > 0 ? (
              <StateChip tone="success">{t("migration.willImport")}</StateChip>
            ) : (
              <StateChip tone="neutral">{t("migration.upToDate")}</StateChip>
            )
          }
          metrics={`+${c.create} ~${c.merge} =${c.skip}`}
        >
          <span className="text-meta">{migrationPlanKindLabel(kind)}</span>
        </LedgerRow>
      ))}
      {plan.items
        .filter((item) => item.kind === "quality-profile" && (item.payload?.sizeLimits || readNativeQualityPolicy(item.payload?.translation?.qualityPolicy)))
        .map((profile) => {
          const sourceProfile = profile.payload?.sourceProfile;
          const targetProfile = profile.payload?.targetProfile;
          const assigned = sourceProfile
            ? plan.items.filter(
                (item) =>
                  (item.kind === "movie" || item.kind === "series") &&
                  item.payload?.sourceProfile?.key === sourceProfile.key
              )
            : [];
          return (
            <details
              key={sourceProfile?.key ?? profile.name}
              className="mt-3 rounded-control border border-rule p-3"
            >
              <summary className="cursor-pointer text-ui font-medium">
                {profile.name}
                {targetProfile
                  ? t("migrationPage.assignedToNativeMediarrPolicy", { name: targetProfile.name })
                  : readNativeQualityPolicy(profile.payload?.translation?.qualityPolicy) ? t("nativeQualityReview.summary") : t("migrationPage.convertedSizeLimits")}
                {sourceProfile ? t("migrationPage.profile", { app: sourceProfile.app, sourceId: sourceProfile.sourceId }) : ""}
              </summary>
              {targetProfile ? (
                <div className="mt-2 grid gap-1 text-meta text-ink-2">
                  <p>{t("migrationPage.assignedToNativeMediarrPolicy2", { name: targetProfile.name })}</p>
                  <p>{t("migrationPage.convertedDonorLimitsRemainVisible")}</p>
                  <p>{t("migrationPage.existingMediaAssignmentsAndFiles")}</p>
                </div>
              ) : (
                <p className="mt-2 text-meta text-ink-2">{t("migrationPage.nativeMediarrPolicyInMib")}</p>
              )}
              {!targetProfile && <NativeQualityPolicyReview payload={profile.payload} />}
              {profile.payload?.sizeLimits && <div className="mt-2 overflow-x-auto">
                <table className="w-full text-left text-meta">
                  <caption className="sr-only">{t("migrationPage.sizeLimitsInMibMin", { name: profile.name })}</caption>
                  <thead>
                    <tr className="border-b border-rule">
                      <th scope="col" className="py-2 pr-3">{t("migrationPage.quality")}</th>
                      <th scope="col" className="pr-3">{t("migrationPage.minimum")}</th>
                      <th scope="col" className="pr-3">{t("migrationPage.preferred")}</th>
                      <th scope="col">{t("migrationPage.maximum")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(profile.payload?.sizeLimits ?? {}).map(([quality, limits]) => (
                      <tr key={quality} className="border-b border-rule">
                        <th scope="row" className="py-2 pr-3 font-medium">
                          {quality}
                        </th>
                        <td className="pr-3">{limits.min ?? t("migrationPage.noLimit")}</td>
                        <td className="pr-3">{limits.preferred ?? t("migrationPage.noPreference")}</td>
                        <td>{limits.max ?? t("migrationPage.noLimit")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>}
              {profile.payload?.sizeNotes?.map((note, index) => (
                <p key={index} className="mt-1 text-meta text-ink-2">
                  {note}
                </p>
              ))}
              {/* ST118: how this profile was translated, and what did not carry over one to one */}
              {(() => {
                const lines = targetProfile ? [] : profileTranslationLines(profile.payload);
                if (lines.length === 0) return null;
                return (
                  <section aria-label={t("st118.title", { name: profile.name })} className="mt-3 grid gap-2 text-meta sm:grid-cols-2">
                    {(["kept", "changed"] as const).map((kind) => {
                      const group = lines.filter((line) => line.kind === kind);
                      if (group.length === 0) return null;
                      return (
                        <div key={kind}>
                          <p className="font-medium text-ink">{t(kind === "kept" ? "st118.keptHeading" : "st118.changedHeading")}</p>
                          <ul className="mt-1 list-disc space-y-0.5 pl-5 text-ink-2">
                            {group.map((line, index) => (
                              <li key={`${line.key}:${index}`}>{t(line.key, line.params ?? {})}</li>
                            ))}
                          </ul>
                        </div>
                      );
                    })}
                  </section>
                );
              })()}
              <details className="mt-3">
                <summary className="cursor-pointer text-meta">{t("migrationPage.sourceProfileAssignments", { length: assigned.length })}</summary>
                <p className="mt-1 text-meta text-ink-2">{t("migrationPage.newItemsUseThisSource")}</p>
                <ul className="mt-2 max-h-64 overflow-y-auto text-meta">
                  {assigned.map((item, index) => (
                    <li key={`${item.kind}:${index}`} className="border-b border-rule py-1">
                      {item.name} · {statusLabel(item.kind)} · {statusLabel(item.action)}
                    </li>
                  ))}
                </ul>
              </details>
            </details>
          );
        })}
      {plan.items
        .filter((i) => i.detail)
        .slice(0, 20)
        .map((i) => (
          <p key={`${i.kind}:${i.name}`} className="mt-1 text-meta text-ink-3">
            <StateChip tone={ACTION_TONE[i.action]}>{i.action.toUpperCase()}</StateChip>{" "}
            <span className="font-medium text-ink-2">{i.name}</span> — {i.detail}
          </p>
        ))}
      {plan.unsupported.length > 0 && (
        <div className="mt-4">
          <SectionLabel>{t("migration.unsupported")}</SectionLabel>
          {plan.unsupported.map((u, idx) => (
            <p
              key={idx}
              className="mt-1 border-l-4 border-warning bg-warning/10 px-3 py-1.5 text-ui"
            >
              <span className="text-label uppercase">{u.area}</span>{" "}
              <span className="font-medium">{u.name}</span> — {u.reason}
            </p>
          ))}
        </div>
      )}
      {plan.conflicts.length > 0 && (
        <div className="mt-4">
          <SectionLabel>{t("migration.conflicts")}</SectionLabel>
          {reportId && <ConflictWorklist reportId={reportId} />}
          {plan.conflicts.map((c, idx) => (
            <p
              key={idx}
              className="mt-1 border-l-4 border-danger bg-danger/10 px-3 py-1.5 text-ui"
            >
              <span className="text-label uppercase">{c.area}</span>{" "}
              <span className="font-medium">{c.name}</span> — {c.reason}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

/** Migration Center (M14): preview-first *Arr/AoNarr imports with honest diff reporting. */
export function MigrationPage() {
  const session = useSession();
  const admin = session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: admin });
  // Owner decision 2026-11-11: settings can be applied while Observe is on (the server writes only
  // Mediarr's own tables there). The Observe state must still be known before Apply opens.
  const canApply = admin && observe.isSuccess && !observe.error;
  const qc = useQueryClient();
  const [appSelection, setAppSelection] = useAppSelection();
  const [selectedReport, setSelectedReport] = useState<{ id: string } | null>(null);
  const selectReport = (id: string | null) => setSelectedReport(id === null ? null : { id });
  const readiness = useSourceReadiness();
  const [source, setSource] = useState<{ app: string; url: string; arrPolicyRepair?: true } | null>(null);
  const [selectedApp, setSelectedApp] = useState<string>("radarr");
  const sourceUrlInput = useRef<HTMLInputElement>(null);
  const [reviewNativeSizes, setReviewNativeSizes] = useState(false);
  const [repairArrPolicy, setRepairArrPolicy] = useState(false);
  const [previewCurrent, setPreviewCurrent] = useState(false);
  const [assignmentCandidates, setAssignmentCandidates] = useState<ArrProfileCandidate[]>([]);
  const previewGeneration = useRef(0);
  const currentSourceIdentity = useRef<string | null>(null);
  const previewSecret = useRef<PreviewSecret | null>(null);
  const applySecret = useRef<{ reportId: string; apiKey?: string } | null>(null);
  const applyInFlight = useRef(false);
  const rewire = useQuery({
    queryKey: ["seerr-rewire"],
    queryFn: () =>
      api<{ steps: string[]; personas: Record<string, { urlBase: string; tokenIssued: boolean }> }>(
        "/migration/seerr-rewire"
      ),
  });

  const preview = useMutation<PreviewMutationResult, Error, void>({
    mutationFn: () =>
      consumeSensitiveRequest(previewSecret, async (request) => {
        const response = await api<PreviewResponse>("/migration/arr/preview", {
          method: "POST",
          body: JSON.stringify(request.body),
        });
        if (
          request.generation !== previewGeneration.current ||
          request.sourceIdentity !== currentSourceIdentity.current
        )
          throw new Error(t("migrationPage.sourceChangedWhileThePreview"));
        return {
          response,
          generation: request.generation,
          sourceIdentity: request.sourceIdentity,
        };
      }),
    onSuccess: (result) => {
      if (
        result.generation !== previewGeneration.current ||
        result.sourceIdentity !== currentSourceIdentity.current
      )
        return;
      setPreviewCurrent(true);
      setAssignmentCandidates(result.response.plan.arrProfileCandidates ?? []);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ["migration-reports"] }),
  });
  const apply = useMutation({
    // R7: apply references the immutable preview (reportId) and re-supplies only the secret. The
    // server rebuilds the plan and refuses to apply if it no longer matches what was previewed.
    mutationFn: () =>
      consumeSensitiveRequest(applySecret, (body) =>
        api<ApplyResponse>("/migration/arr/apply", {
          method: "POST",
          body: JSON.stringify(body),
        })
      ),
    onSettled: async () => {
      try {
        await qc.invalidateQueries({ queryKey: ["migration-reports"] });
      } finally {
        applyInFlight.current = false;
      }
    },
  });
  const isApplyPending = () => apply.isPending || applyInFlight.current;

  const invalidatePreview = () => {
    if (isApplyPending()) return;
    previewSecret.current = null;
    setPreviewCurrent(false);
    preview.reset();
    apply.reset();
  };

  const preflightAdmin = async (): Promise<boolean> => {
    const result = await session.refetch();
    const allowed = result.isSuccess && result.data?.user.role === "admin";
    if (!allowed && result.isSuccess && !isApplyPending()) {
      previewGeneration.current += 1;
      currentSourceIdentity.current = null;
      previewSecret.current = null;
      setSource(null);
      setPreviewCurrent(false);
      setAssignmentCandidates([]);
      preview.reset();
      apply.reset();
    }
    return allowed;
  };

  const repreviewWithAssignments = (input: {
    sourceIdentity: string;
    apiKey: string;
    assignments: ArrProfileAssignment[];
  }) => {
    if (!admin || !source || isApplyPending()) return;
    const sourceIdentity = JSON.stringify([source.app, source.url]);
    if (input.sourceIdentity !== sourceIdentity || currentSourceIdentity.current !== sourceIdentity)
      return;
    const generation = ++previewGeneration.current;
    setPreviewCurrent(false);
    apply.reset();
    previewSecret.current = {
      body: {
        app: source.app,
        url: source.url,
        apiKey: input.apiKey,
        arrSizePolicy: "native-reviewed",
        arrProfileAssignments: input.assignments,
        ...(source.arrPolicyRepair ? { arrPolicyRepair: true } : {}),
      },
      generation,
      sourceIdentity,
    };
    preview.mutate();
  };

  return (
    <div className="mx-auto max-w-5xl px-5 pb-16 md:px-8">
      <PageHeader
        eyebrow={t("migrationPage.dataAdoption")}
        title={t("migration.title")}
        subtitle={t("migrationPage.importLegacyArrConfigurationsReconcile")}
      />

      {/* ST114: step 1 (which old apps) and the per-app steps, linking into the panels below. */}
      <MigrationWizard selection={appSelection} onChange={setAppSelection} />
      <SourceReadinessCards
        visible={visibleApps(readiness.data ?? null, appSelection)}
        onFileReport={selectReport}
      />
      <CutoverChecklistSection />
      <KeptSources />

      <section className="mt-8">
        <div id="takeover" className="scroll-mt-6">
          <TakeoverPanel />
        </div>
        <div id="download-adoption" className="my-6 scroll-mt-6">
          <DownloadAdoptionPanel />
        </div>
        <div id="migration-source" className="scroll-mt-6">
          <SectionLabel>{t("migration.source")}</SectionLabel>
        </div>
        <p className="py-1 text-ui text-ink-3">{t("migration.hint")}</p>
        <form
          className="flex flex-wrap items-center gap-2 py-3"
          onChange={() => {
            if (isApplyPending()) return;
            previewGeneration.current += 1;
            currentSourceIdentity.current = null;
            previewSecret.current = null;
            preview.reset();
            apply.reset();
            setSource(null);
            setPreviewCurrent(false);
            setAssignmentCandidates([]);
          }}
          onSubmit={(e: FormEvent<HTMLFormElement>) => {
            e.preventDefault();
            if (!admin || preview.isPending || isApplyPending()) return;
            const data = new FormData(e.currentTarget);
            const videoArr = selectedApp === "radarr" || selectedApp === "sonarr";
            const body = {
              app: String(data.get("app")),
              url: String(data.get("url") ?? "").trim(),
              ...typedKey(data),
              ...(videoArr && (reviewNativeSizes || repairArrPolicy)
                ? { arrSizePolicy: "native-reviewed" as const }
                : {}),
              ...(videoArr && repairArrPolicy ? { arrPolicyRepair: true as const } : {}),
            };
            if (!body.url) return;
            const generation = ++previewGeneration.current;
            const sourceIdentity = JSON.stringify([body.app, body.url]);
            preview.reset();
            apply.reset();
            setSource({ app: body.app, url: body.url, ...(body.arrPolicyRepair ? { arrPolicyRepair: true } : {}) });
            setPreviewCurrent(false);
            setAssignmentCandidates([]);
            currentSourceIdentity.current = sourceIdentity;
            previewSecret.current = { body, generation, sourceIdentity };
            preview.mutate();
            const keyInput = e.currentTarget.elements.namedItem("apiKey");
            if (keyInput instanceof HTMLInputElement) keyInput.value = "";
          }}
        >
          <fieldset
            disabled={!admin || preview.isPending || isApplyPending()}
            className="flex w-full flex-wrap items-center gap-2"
          >
            <ArrDiscovery
              onUse={(app, url) => {
                if (APPS.includes(app as (typeof APPS)[number])) setSelectedApp(app);
                if (sourceUrlInput.current) sourceUrlInput.current.value = url;
              }}
            />
            <select
              value={selectedApp}
              onChange={(event) => {
                setSelectedApp(event.target.value);
                setReviewNativeSizes(false);
                setRepairArrPolicy(false);
              }}
              name="app"
              aria-label={t("migration.app")}
              className="rounded-panel border border-rule bg-interactive px-3 py-2 text-ui"
            >
              {APPS.map((a) => (
                <option key={a} value={a}>
                  {a}
                </option>
              ))}
            </select>
            <input
              ref={sourceUrlInput}
              name="url"
              placeholder="http://host:7878"
              aria-label={t("migrationPage.url")}
              className="w-64 rounded-panel border border-rule bg-interactive px-3 py-2 text-ui"
            />
            <input
              name="apiKey"
              type="password"
              autoComplete="off"
              placeholder={t("migrationPage.apiKey")}
              aria-label={t("migrationPage.apiKey")}
              className="w-64 rounded-panel border border-rule bg-interactive px-3 py-2 text-ui"
            />
            {(selectedApp === "radarr" || selectedApp === "sonarr") && (
              <div className="w-full border-l-2 border-rule pl-3 py-2 text-ui text-ink-2">
                <label className="flex min-h-11 items-center gap-2">
                  <input type="checkbox" checked={repairArrPolicy}
                    onChange={(event) => setRepairArrPolicy(event.target.checked)} />
                  {t("migrationPage.repairArrPolicy")}
                </label>
                <label className="flex min-h-11 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={reviewNativeSizes}
                    onChange={(event) => setReviewNativeSizes(event.target.checked)}
                  />{t("migrationPage.previewSizeLimitsAdaptedTo")}</label>
                <p>{t("migrationPage.includeNumericMinimumMaximumAnd")}</p>
                <details className="mt-2">
                  <summary className="cursor-pointer text-ink">{t("migrationPage.howSizeDecisionsDiffer")}</summary>
                  <p className="mt-1">{t("migrationPage.mediarrRequiresVerifiedRuntimeTo")}</p>
                </details>
              </div>
            )}
            <Button
              type="submit"
              variant="primary"
              aria-busy={preview.isPending}
              disabled={!admin || preview.isPending || isApplyPending()}
            >
              {t("migration.preview") + (preview.isPending ? ` · ${t("common.loading")}` : "")}
            </Button>
          </fieldset>
        </form>

        {!admin && (
          <p className="text-meta text-ink-2">{t("migrationPage.anAdministratorAccountIsRequired")}</p>
        )}
        {/* ST114: the wizard's "Apply settings" step lands here, next to the preview it applies. */}
        <div id="migration-apply" className="scroll-mt-6" />
        {admin && (!canApply || observe.data?.observe) && (
          <p className="text-meta text-ink-2">
            {observe.data?.observe
              ? t("migrationPage.observeIsActivePreviewRemains")
              : t("migrationPage.applyingIsDisabledUntilThe")}
          </p>
        )}
        {previewCurrent && preview.data && (
          <>
            <PlanView plan={preview.data.response.plan} reportId={preview.data.response.reportId} />
            <form
              className="mt-4 flex flex-wrap items-center gap-3"
              onSubmit={(event: FormEvent<HTMLFormElement>) => {
                event.preventDefault();
                if (
                  !canApply ||
                  !previewCurrent ||
                  !preview.data ||
                  preview.isPending ||
                  isApplyPending() ||
                  !source
                )
                  return;
                const data = new FormData(event.currentTarget);
                const apiKey = String(data.get("applyApiKey") ?? "").trim();
                applySecret.current = {
                  reportId: preview.data.response.reportId,
                  ...(apiKey ? { apiKey } : {}),
                };
                applyInFlight.current = true;
                apply.mutate();
                event.currentTarget.reset();
              }}
            >
              <input
                name="applyApiKey"
                type="password"
                autoComplete="off"
                placeholder={t("migrationPage.reEnterApiKey")}
                aria-label={t("migrationPage.reEnterApiKey")}
                className="w-64 rounded-panel border border-rule bg-interactive px-3 py-2 text-ui"
              />
              <Button
                type="submit"
                variant="primary"
                aria-busy={isApplyPending()}
                disabled={
                  !canApply ||
                  !previewCurrent ||
                  preview.isPending ||
                  isApplyPending() ||
                  !source ||
                  !preview.data
                }
              >
                {t("migration.apply") + (isApplyPending() ? ` · ${t("common.loading")}` : "")}
              </Button>
              <span className="text-meta text-ink-3">{t("migration.applyHint")} {t("migrationPage.keyMayBeBlank")}</span>
            </form>
          </>
        )}
        {admin && (
          <DisclosureSection
            title={t("ux.migration.arrRepairs")}
            hint={t("ux.migration.arrRepairsHint")}
            className="mt-6"
          >
            <FormatRepairPanel />
            {(selectedApp === "radarr" || selectedApp === "sonarr") && <ArrQualityBases />}
            <RadarrLinksRules />
            <RadarrLinksRules source="sonarr" />
            <ArrProfileRoots />
            <MigrationRegistrationRoots />
          </DisclosureSection>
        )}
        {admin && source && assignmentCandidates.length > 0 && (
          <ArrProfileAssignments
            key={JSON.stringify([source.app, source.url])}
            candidates={assignmentCandidates}
            source={source}
            admin={admin}
            previewPending={preview.isPending}
            applyPending={isApplyPending()}
            preflightAdmin={preflightAdmin}
            invalidatePreview={invalidatePreview}
            repreview={repreviewWithAssignments}
          />
        )}
        {apply.data && (
          <div className="mt-4 border-l-4 border-success bg-success/10 px-3 py-2 text-ui">
            <p>
              {t("migration.applied")}: +{apply.data.result.created} ~{apply.data.result.merged} =
              {apply.data.result.skipped}
              {apply.data.result.failed.length > 0 &&
                t("migrationPage.failed", { length: apply.data.result.failed.length })}
            </p>
            {apply.data.backupPath && (
              <p className="font-mono text-meta text-ink-3">
                {t("migration.backup")}: {apply.data.backupPath}
              </p>
            )}
            {/* ST109: where to go back to if this migration step was not what you wanted */}
            <Link className="text-meta text-accent underline underline-offset-2" to="/system" hash="backup-restore">
              {t("st109.restoreLink")}
            </Link>
            {apply.data.previewReportId && (source?.app === "radarr" || source?.app === "sonarr") && (
              <ArrHistoryImport previewReportId={apply.data.previewReportId} />
            )}
          </div>
        )}
        {(preview.error ?? apply.error) && (
          <p className="mt-3 border-l-4 border-danger bg-danger/10 px-3 py-2 text-ui">
            {String(
              (preview.error ?? apply.error) instanceof Error
                ? (preview.error ?? (apply.error as Error)).message
                : (preview.error ?? apply.error)
            )}
          </p>
        )}
      </section>

      <FileReconcileSection allowReview={admin} />

      <DisclosureSection
        title={t("ux.migration.prowlarrSeerr")}
        hint={t("ux.migration.prowlarrSeerrHint")}
        className="mt-6"
      >
        <ProwlarrCompareSection />
        <section>
          <SectionLabel>{t("migration.seerr")}</SectionLabel>
          {rewire.data && (
            <ol className="mt-2 list-decimal space-y-1 pl-6 text-ui text-ink-2">
              {rewire.data.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          )}
        </section>
      </DisclosureSection>

      <DisclosureSection
        title={t("ux.migration.otherImports")}
        hint={t("ux.migration.otherImportsHint")}
        className="mt-4"
      >
        <ArrBackupMigration validatePlan={isPlan} renderPlan={(plan, reportId) => isPlan(plan) ? <PlanView plan={plan} reportId={reportId} /> : null} />
        <LetterboxdImport />
      </DisclosureSection>

      <MigrationReportsSection selectedReport={selectedReport} onSelectReport={selectReport} allowReview={admin} />
    </div>
  );
}
