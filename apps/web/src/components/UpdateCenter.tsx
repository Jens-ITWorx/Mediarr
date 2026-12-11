import { ComponentVersions } from "./ComponentVersions.js";
import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api, ApiRequestError } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import {
  Button,
  LedgerRow,
  Panel,
  QueryErrorState,
  SelectInput,
  StateChip,
  TextInput,
  Toggle,
  type StateTone,
} from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { toast } from "./ToastHost.js";
import { rollbackAdvice, updateCommands } from "../lib/update-commands.js";

/**
 * Update / Release Center (§21–§25).
 *
 * The page answers three questions in order, because that is the order an operator asks them: what
 * am I running, what would change, and can I take it right now. The readiness verdict leads with the
 * one thing that would go wrong rather than a green tick — a "READY" that nobody believes is worse
 * than no verdict at all.
 *
 * There is no Update button. Mediarr cannot reach the container runtime, and offering a control that
 * cannot work would be worse than saying so plainly.
 */

interface ReadinessCheck {
  id: string;
  level: "READY" | "WARNING" | "BLOCKED";
  title: string;
  detail: string;
  remedy?: string;
}

interface UpdateStatus {
  current: {
    version: string;
    schemaVersion: string;
    channel: string;
    appliedMigrations: number;
  };
  available: {
    version: string;
    channel: string;
    publishedAt: string | null;
    notes: string | null;
    newMigrations: number;
    minimumVersion: string | null;
    breaking: boolean;
    digest: string | null;
    image?: string | null;
  } | null;
  updateSourceConfigured: boolean;
  autoCheck?: boolean;
  rollback?: { previousVersion: string; backupName: string; backupCreatedAt: string; backupSchemaVersion: string } | null;
  lastCheckedAt: string | null;
  lastCheckError: string | null;
  readiness: { level: "READY" | "WARNING" | "BLOCKED"; checks: ReadinessCheck[] };
  applyGuidance: { selfUpdateSupported: boolean; reason: string; steps: string[] };
}

const LEVEL_TONE: Record<ReadinessCheck["level"], StateTone> = {
  READY: "success",
  WARNING: "warning",
  BLOCKED: "danger",
};

const LEVEL_SUMMARY: Record<ReadinessCheck["level"], string> = {
  get READY() { return t("updateCenter.nothingStandsInTheWay"); },
  get WARNING() { return t("updateCenter.anUpdateWillWorkBut"); },
  get BLOCKED() { return t("updateCenter.updatingNowCanLoseData"); },
};

function CopyLine({ value, label }: { value: string; label: string }) {
  const canCopy = typeof navigator !== "undefined" && !!navigator.clipboard;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <code className="min-w-0 break-all rounded-control bg-shell px-2 py-1 text-meta text-ink">{value}</code>
      {canCopy && (
        <Button
          variant="ghost"
          aria-label={t("st111.copyLabel", { what: label })}
          onClick={() => {
            void navigator.clipboard
              .writeText(value)
              .then(() => toast({ title: t("st111.copied") }))
              .catch(() => toast({ title: t("st111.copyFailed"), tone: "danger" }));
          }}
        >
          {t("st111.copy")}
        </Button>
      )}
    </div>
  );
}

/** ST111: exact, copyable steps — only with the image reference the release source published. */
function ExactUpdateSteps({ image, version }: { image: string | null; version: string }) {
  const commands = updateCommands(image);
  return (
    <section aria-label={t("st111.title", { version })} className="mt-4 space-y-2">
      <p className="text-ui font-semibold text-ink">{t("st111.title", { version })}</p>
      {!commands ? (
        <p className="text-meta text-ink-3">{t("st111.noImage")}</p>
      ) : (
        <>
          <p className="text-meta text-ink-2">{t("st111.docker")}</p>
          <CopyLine value={commands.pull} label={t("st111.docker")} />
          <p className="text-meta text-ink-2">{t("st111.compose")}</p>
          <CopyLine value={commands.compose} label={t("st111.compose")} />
          <p className="text-meta text-ink-2">{t("st111.unraid")}</p>
          <CopyLine value={commands.unraidRepository} label={t("st111.unraid")} />
        </>
      )}
    </section>
  );
}

/** ST112: the previous version, the backup that belongs to it, and the steps back. */
function WayBack({
  rollback,
  currentSchemaVersion,
  currentVersion,
}: {
  rollback: { previousVersion: string; backupName: string; backupCreatedAt: string; backupSchemaVersion: string } | null;
  currentSchemaVersion: string;
  currentVersion: string;
}) {
  const advice = rollbackAdvice(rollback, currentSchemaVersion);
  return (
    <section aria-label={t("st112.title")} className="mt-4 space-y-1">
      <p className="text-ui font-semibold text-ink">{t("st112.title")}</p>
      {advice.kind === "none" || !rollback ? (
        <p className="text-meta text-ink-3">{t("st112.none", { version: currentVersion })}</p>
      ) : (
        <>
          <p className="text-meta text-ink-2">
            {t("st112.previous", { version: advice.previousVersion, backup: rollback.backupName, date: formatDateTime(rollback.backupCreatedAt) })}
          </p>
          <ol className="list-decimal space-y-1 pl-5 text-meta text-ink-2">
            {advice.kind === "schemaChanged" ? (
              <li>{t("st112.stepRestore", { backup: rollback.backupName })}</li>
            ) : (
              <li>{t("st112.stepNoRestore")}</li>
            )}
            <li>{t("st112.stepImage", { version: advice.previousVersion })}</li>
            <li>{t("st112.stepCheck")}</li>
          </ol>
        </>
      )}
    </section>
  );
}

export function UpdateCenter() {
  const qc = useQueryClient();
  const [editingSource, setEditingSource] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const status = useQuery({
    queryKey: ["system", "updates"],
    queryFn: () => api<UpdateStatus>("/system/updates"),
  });
  const check = useMutation({
    mutationFn: () => api<UpdateStatus>("/system/updates/check", { method: "POST" }),
    onSuccess: (next) => {
      setError(null);
      qc.setQueryData(["system", "updates"], next);
    },
    onError: (err) =>
      setError(err instanceof ApiRequestError ? err.message : t("residual.could_not_reach_the_release_source_7bf4ae")),
  });
  const save = useMutation({
    mutationFn: (body: { channel?: string; manifestUrl?: string | null; autoCheck?: boolean }) =>
      api("/system/updates/settings", { method: "PUT", body: JSON.stringify(body) }),
    onSuccess: (_result, body) => {
      if ("manifestUrl" in body) setEditingSource(false);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ["system", "updates"] }),
  });

  const data = status.data;
  if (status.isPending) {
    return (
      <Panel title={t("updateCenter.updates")}>
        <p className="text-ui text-ink-3">{t("updateCenter.loadingReleaseInformation")}</p>
      </Panel>
    );
  }
  if (!data) return <Panel title={t("updateCenter.updates")}><QueryErrorState error={status.error} onRetry={() => void status.refetch()} /></Panel>;
  const settingsReady = status.isSuccess && !status.isFetching && !save.isPending;

  const level = data.readiness.level;
  const blocking = data.readiness.checks.filter((c) => c.level === "BLOCKED");
  const warning = data.readiness.checks.filter((c) => c.level === "WARNING");

  return (
    <div className="space-y-4">
      {status.isError && <QueryErrorState error={status.error} onRetry={() => void status.refetch()} />}
      <Panel
        title={t("updateCenter.thisInstance")}
        description={t("updateCenter.whatIsRunningRightNow")}
      >
        <div className="flex flex-wrap items-center gap-4 text-ui">
          <span className="text-ui">v{data.current.version}</span>
          <span className="text-ink-3">{t("updateCenter.schemaMigrationsApplied", { schemaVersion: data.current.schemaVersion, appliedMigrations: data.current.appliedMigrations })}</span>
          <label className="flex items-center gap-2 text-ink-2">{t("updateCenter.channel")}<SelectInput
              className="w-32"
              value={data.current.channel}
              disabled={!settingsReady}
              onChange={(e) => save.mutate({ channel: e.target.value })}
            >
              <option value="stable">{t("updateCenter.stable")}</option>
              <option value="beta">{t("updateCenter.beta")}</option>
              <option value="dev">{t("updateCenter.dev")}</option>
            </SelectInput>
          </label>
          <span className="ml-auto flex gap-2">
            <Button
              onClick={() => check.mutate()}
              disabled={check.isPending || !data.updateSourceConfigured}
              title={
                data.updateSourceConfigured
                  ? undefined
                  : t("updateCenter.setAReleaseSourceFirst")
              }
            >
              {check.isPending ? t("updateCenter.checking") : t("updateCenter.checkForUpdates")}
            </Button>
            <Button onClick={() => setEditingSource((v) => !v)}>
              {data.updateSourceConfigured ? t("updateCenter.changeSource") : t("updateCenter.setSource")}
            </Button>
          </span>
        </div>

        {!data.updateSourceConfigured && (
          <p className="mt-3 text-meta text-ink-3">{t("updateCenter.noReleaseSourceIsConfigured")}</p>
        )}
        {/* ST110: opt-in daily check of the configured source, next to the manual button */}
        <div className="mt-3">
          <Toggle
            id="updates-auto-check"
            label={t("st110.daily")}
            checked={data.autoCheck === true}
            disabled={!settingsReady}
            onChange={(checked) => save.mutate({ autoCheck: checked })}
          />
          <p className="mt-1 text-meta text-ink-3">
            {data.updateSourceConfigured ? t("st110.hint") : t("st110.needsSource")}
          </p>
        </div>
        {data.lastCheckedAt && (
          <p className="mt-2 text-meta text-ink-3">{t("updateCenter.lastChecked", { formatDateTime: formatDateTime(data.lastCheckedAt), value: data.lastCheckError ? t("residual.failed_value0_fd42ac", { value0: data.lastCheckError }) : "" })}
          </p>
        )}
        {error && (
          <p role="alert" className="mt-2 text-meta text-danger">
            {error}
          </p>
        )}
        {save.isError && <QueryErrorState error={save.error} />}

        {editingSource && (
          <form
            className="mt-3 flex flex-wrap items-end gap-2"
            onSubmit={(e: FormEvent<HTMLFormElement>) => {
              e.preventDefault();
              if (!settingsReady) return;
              const value = String(new FormData(e.currentTarget).get("manifestUrl") ?? "").trim();
              save.mutate({ manifestUrl: value === "" ? null : value });
            }}
          >
            <label className="flex-1 text-meta text-ink-2">{t("updateCenter.releaseManifestUrlBlankTo")}<TextInput
                name="manifestUrl"
                type="url"
                placeholder="https://releases.example/mediarr.json"
                className="mt-1"
              />
            </label>
            <Button type="submit" variant="primary" disabled={!settingsReady}>{t("updateCenter.save")}</Button>
          </form>
        )}
      </Panel>

      {data.available ? (
        <Panel
          title={t("updateCenter.availableV", { version: data.available.version })}
          description={
            data.available.publishedAt
              ? t("updateCenter.publishedOn", { formatDateTime: formatDateTime(data.available.publishedAt), channel: data.available.channel })
              : t("updateCenter.onTheChannel", { channel: data.available.channel })
          }
        >
          <div className="flex flex-wrap items-center gap-3 text-ui">
            {data.available.breaking && <StateChip tone="warning">{t("updateCenter.breakingChanges")}</StateChip>}
            <span className="text-ink-2">
              {data.available.newMigrations > 0
                ? t("updateCenter.changesTheDatabaseSchemaA")
                : t("updateCenter.noSchemaChange")}
            </span>
            {data.available.minimumVersion && (
              <span className="text-ink-3">{t("updateCenter.requiresV", { minimumVersion: data.available.minimumVersion })}</span>
            )}
            {data.available.digest && (
              <span className="font-mono text-meta text-ink-3">{data.available.digest}</span>
            )}
          </div>
          {data.available.notes && (
            <p className="mt-3 whitespace-pre-wrap text-ui text-ink-2">
              {data.available.notes}
            </p>
          )}
        </Panel>
      ) : (
        <Panel title={t("updateCenter.available")}>
          <p className="text-ui text-ink-3">
            {data.updateSourceConfigured
              ? t("updateCenter.thisInstanceIsUpTo")
              : t("updateCenter.nothingToReportUntilA")}
          </p>
        </Panel>
      )}

      <Panel
        title={t("updateCenter.updateReadiness")}
        description={t("updateCenter.whetherThisInstanceCanSafely")}
      >
        <div className="flex flex-wrap items-center gap-3">
          <StateChip tone={LEVEL_TONE[level]}>{level}</StateChip>
          <span className="text-ui text-ink-2">{LEVEL_SUMMARY[level]}</span>
        </div>

        {/* Blocking items first, then warnings: the reader should not have to scan for the one that
            actually stops them. */}
        <div className="mt-3">
          {[...blocking, ...warning, ...data.readiness.checks.filter((c) => c.level === "READY")].map(
            (c) => (
              <LedgerRow key={c.id} state={<StateChip tone={LEVEL_TONE[c.level]}>{c.level}</StateChip>}>
                <div className="min-w-0">
                  <p className="text-ui font-medium">{c.title}</p>
                  <p className="text-meta text-ink-3">{c.detail}</p>
                  {c.remedy && <p className="mt-0.5 text-meta text-ink-2">→ {c.remedy}</p>}
                </div>
              </LedgerRow>
            )
          )}
        </div>
      </Panel>

      <Panel
        title={t("updateCenter.howToApplyAnUpdate")}
        description={t("updateCenter.mediarrReportsYouApplyIt")}
      >
        <p className="text-ui text-ink-2">{data.applyGuidance.reason}</p>
        <ol className="mt-3 list-decimal space-y-1 pl-5 text-ui text-ink-2">
          {data.applyGuidance.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        {data.available && <ExactUpdateSteps image={data.available.image ?? null} version={data.available.version} />}
        <WayBack rollback={data.rollback ?? null} currentSchemaVersion={data.current.schemaVersion} currentVersion={data.current.version} />
        <Link
          to="/system"
          hash="backup-restore"
          className="mt-3 inline-block text-ui text-accent underline underline-offset-4"
        >{t("updateCenter.openBackupRestore")}</Link>
      </Panel>
      <ComponentVersions />
    </div>
  );
}
