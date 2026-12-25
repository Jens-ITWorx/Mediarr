import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import {
  activityLines,
  conditionText,
  lastActivityText,
  missingItems,
  parseCutoverChecklist,
  parseSourceReadiness,
  verdictLabel,
  type ConditionId,
  type SourceApp,
} from "../lib/cutover-readiness.js";
import { formatRecent } from "../lib/format.js";
import { Button, ExactTime, QueryErrorState, SectionLabel, StateChip, type StateTone } from "./ui/index.js";

const VERDICT_TONE: Record<SourceApp["verdict"], StateTone> = {
  ready: "success",
  not_ready: "warning",
  not_started: "neutral",
  optional: "neutral",
};

/** Brand names of the donor apps read as names ("Radarr"), never as translated words. */
export const appName = (app: string) => app.charAt(0).toUpperCase() + app.slice(1);

/** Fixed in-app destinations per condition; a server-sent path is never followed blindly. */
const FIX_LINKS: Record<ConditionId, { to: "/system" | "/settings" | "/migration" | "/integrations" | "/operations"; hash: string }> = {
  backup: { to: "/system", hash: "backup-restore" },
  client_paths: { to: "/settings", hash: "download-clients" },
  download_incidents: { to: "/operations", hash: "attention" },
  source_apps: { to: "/migration", hash: "source-readiness" },
  connections: { to: "/integrations", hash: "media-servers" },
  conflicts: { to: "/migration", hash: "migration-source" },
  takeover_mode: { to: "/migration", hash: "takeover" },
};

function SourceCard({ app, now, onFileReport }: {
  app: SourceApp;
  now: number;
  onFileReport: (reportId: string) => void;
}) {
  const missing = missingItems(app, now);
  const open = missing.length;
  return (
    <li className="flex min-w-0 flex-col gap-2 border-t border-rule py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-ui font-semibold text-ink">{appName(app.app)}</h3>
        <StateChip tone={VERDICT_TONE[app.verdict]}>{verdictLabel(app.verdict)}</StateChip>
      </div>
      <p className="text-meta text-ink-2">
        <ExactTime at={app.lastActivityAt}>{lastActivityText(app, now)}</ExactTime>
      </p>
      <details className="text-meta text-ink-2">
        <summary className="cursor-pointer text-ui font-medium text-ink">
          {t("sourceReadiness.missing", { count: open })}
        </summary>
        <div className="grid gap-2 pt-2">
          {open === 0 ? (
            <p>{t("sourceReadiness.nothingMissing")}</p>
          ) : (
            <ul className="list-disc space-y-1 pl-5">
              {missing.map((item, index) => (
                <li key={`${index}:${item}`}>{item}</li>
              ))}
            </ul>
          )}
          {app.instances.some((instance) => activityLines(instance, now).length > 0) && (
            <div>
              <p className="font-medium text-ink">{t("sourceReadiness.activityHeading")}</p>
              {app.instances.map((instance) => {
                const fileReport = instance.filesApply;
                return (
                  <ul key={instance.location} className="space-y-0.5">
                    {app.instances.length > 1 && (
                      <li className="font-mono [overflow-wrap:anywhere]">{instance.location}</li>
                    )}
                    {activityLines(instance, now).map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                    {fileReport && (fileReport.counts.sonarrHeld ?? 0) > 0 && (
                      <li>
                        <Button
                          variant="secondary"
                          aria-controls="migration-report-detail"
                          className="mt-1"
                          onClick={() => onFileReport(fileReport.reportId)}
                        >
                          {t("sourceReadiness.reviewSonarrFiles")}
                        </Button>
                      </li>
                    )}
                  </ul>
                );
              })}
            </div>
          )}
          <p>{t("sourceReadiness.downloadsNotChecked")}</p>
        </div>
      </details>
    </li>
  );
}

/** The shared, actor-keyed read of GET /migration/source-readiness (one request for every reader). */
export function useSourceReadiness() {
  const session = useSession();
  const actor = session.data?.user.id ?? null;
  const admin = session.data?.user.role === "admin";
  return useQuery({
    // Under the reports prefix, so every new migration report refreshes the cards as well.
    queryKey: ["migration-reports", "source-readiness", actor],
    enabled: admin && actor !== null,
    queryFn: async ({ signal }) =>
      parseSourceReadiness(await api<unknown>("/migration/source-readiness", { signal })),
  });
}

/**
 * ST115/ST116: one status card per old app plus Seerr's rewire state, read-only. With `visible`
 * (ST114 step 1), apps the operator did not tick and never applied are left out, never "missing".
 */
export function SourceReadinessCards({ visible, onFileReport }: {
  visible?: ReadonlySet<string>;
  onFileReport: (reportId: string) => void;
}) {
  const session = useSession();
  const admin = session.data?.user.role === "admin";
  const readiness = useSourceReadiness();
  if (!admin) return null;
  const now = Date.now();
  return (
    <section id="source-readiness" className="mt-8 scroll-mt-6" aria-labelledby="source-readiness-title">
      <SectionLabel
        trailing={
          <Link to="/migration" hash="cutover-checklist" className="text-accent underline">
            {t("sourceReadiness.openChecklist")}
          </Link>
        }
      >
        <span id="source-readiness-title">{t("sourceReadiness.title")}</span>
      </SectionLabel>
      <p className="text-meta text-ink-3">{t("sourceReadiness.hint")}</p>
      {readiness.isPending && (
        <p className="py-3 text-ui text-ink-3" role="status" aria-live="polite">
          {t("sourceReadiness.loading")}
        </p>
      )}
      {readiness.isError && (
        <QueryErrorState error={readiness.error} onRetry={() => void readiness.refetch()} />
      )}
      {readiness.data && (
        <>
          {readiness.data.truncated && (
            <p className="mt-2 border-l-4 border-warning bg-warning/10 px-3 py-2 text-ui text-ink" role="status">
              {t("sourceReadiness.truncated")}
            </p>
          )}
          {visible && readiness.data.apps.some((app) => !visible.has(app.app)) && (
            <p className="mt-2 text-meta text-ink-3">
              {t("sourceReadiness.hiddenApps", {
                count: readiness.data.apps.filter((app) => !visible.has(app.app)).length,
              })}
            </p>
          )}
          <ul className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {readiness.data.apps.filter((app) => !visible || visible.has(app.app)).map((app) => (
              <SourceCard key={app.app} app={app} now={now} onFileReport={onFileReport} />
            ))}
            <li className="flex min-w-0 flex-col gap-2 border-t border-rule py-4">
              <h3 className="text-ui font-semibold text-ink">{t("sourceReadiness.seerr")}</h3>
              <p className="text-meta text-ink-3">{t("sourceReadiness.seerrHint")}</p>
              <ul className="space-y-1 text-meta text-ink-2">
                {Object.entries(readiness.data.seerr.personas).map(([app, persona]) => (
                  <li key={app}>
                    {t(persona.tokenIssued ? "sourceReadiness.seerrToken" : "sourceReadiness.seerrNoToken", {
                      app: appName(app),
                    })}
                  </li>
                ))}
              </ul>
            </li>
          </ul>
        </>
      )}
    </section>
  );
}

/**
 * ST117: the cutover-day checklist. It reads only when asked (it probes the download clients), is
 * green only when every condition holds, and never switches the takeover stage itself.
 */
export function CutoverChecklistSection() {
  const session = useSession();
  const actor = session.data?.user.id ?? null;
  const admin = session.data?.user.role === "admin";
  const [requested, setRequested] = useState(false);
  const checklist = useQuery({
    queryKey: ["cutover-checklist", actor],
    enabled: requested && admin && actor !== null,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) =>
      parseCutoverChecklist(await api<unknown>("/migration/cutover-checklist", { signal })),
  });
  if (!admin) return null;
  const now = Date.now();
  const busy = checklist.isFetching;
  const failing = checklist.data?.conditions.filter((c) => c.status !== "pass").length ?? 0;
  return (
    <section id="cutover-checklist" className="mt-8 scroll-mt-6" aria-labelledby="cutover-checklist-title">
      <SectionLabel>
        <span id="cutover-checklist-title">{t("cutoverChecklist.title")}</span>
      </SectionLabel>
      <p className="text-meta text-ink-3">{t("cutoverChecklist.hint")}</p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button
          disabled={busy}
          onClick={() => (requested ? void checklist.refetch() : setRequested(true))}
        >
          {t(checklist.data ? "cutoverChecklist.recheck" : "cutoverChecklist.check")}
        </Button>
        {checklist.data && (
          <span className="text-meta text-ink-3">
            <ExactTime at={checklist.data.generatedAt}>
              {t("cutoverChecklist.checkedAt", { age: formatRecent(checklist.data.generatedAt, now) })}
            </ExactTime>
          </span>
        )}
      </div>
      {busy && (
        <p className="py-3 text-ui text-ink-3" role="status" aria-live="polite">
          {t("cutoverChecklist.checking")}
        </p>
      )}
      {checklist.isError && !busy && (
        <QueryErrorState error={checklist.error} onRetry={() => void checklist.refetch()} />
      )}
      {checklist.data && (
        <div className="mt-3">
          <p
            className={`border-l-4 px-3 py-2 text-ui text-ink ${checklist.data.ready ? "border-success bg-success/10" : "border-warning bg-warning/10"}`}
            role="status"
          >
            {checklist.data.ready
              ? t("cutoverChecklist.ready")
              : t("cutoverChecklist.notReady", { count: failing })}
          </p>
          <ul className="mt-2">
            {checklist.data.conditions.map((condition) => {
              const text = conditionText(condition, now);
              const fix = FIX_LINKS[condition.id];
              return (
                <li
                  key={condition.id}
                  className="flex flex-wrap items-start gap-x-4 gap-y-1 border-b border-rule py-2.5 last:border-b-0"
                >
                  <div className="min-w-0 flex-1 basis-60">
                    <p className="text-ui font-medium text-ink">{text.title}</p>
                    <p className="text-meta text-ink-2">{text.detail}</p>
                  </div>
                  <StateChip
                    tone={condition.status === "pass" ? "success" : condition.status === "fail" ? "warning" : "neutral"}
                  >
                    {condition.status === "pass" ? "met" : condition.status === "fail" ? "not_met" : "unknown"}
                  </StateChip>
                  {condition.status !== "pass" && (
                    <Link to={fix.to} hash={fix.hash} className="text-meta text-accent underline">
                      {t("cutoverChecklist.fix")}
                    </Link>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}
