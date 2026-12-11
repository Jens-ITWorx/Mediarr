import { useId } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import {
  coverageSummary,
  mappingSuggestions,
  sessionTitle,
  transcodeExplanation,
  type LiveSession,
  type RootCoverageReport,
} from "../lib/media-server-live.js";
import { t, type MessageKey } from "../i18n/messages.js";
import { Button, StateChip } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { TranscodeProblems } from "./TranscodeProblems.js";

interface ServerRow {
  id: string;
  name: string;
  enabled: boolean;
}

const decisionTone = (decision: LiveSession["decision"]) =>
  decision === "transcode" ? "warning" : decision ? "success" : "neutral";

function RootCoverage({ server }: { server: ServerRow }) {
  const coverage = useQuery({
    queryKey: ["integrations", server.id, "root-coverage"],
    queryFn: () => api<RootCoverageReport>(`/integrations/${encodeURIComponent(server.id)}/root-coverage`),
    enabled: false,
    retry: false,
  });
  const data = coverage.data;
  const summary = data ? coverageSummary(data) : null;
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="text-ui font-semibold">{t("mediaServerCoverage.title")}</h4>
        <Button onClick={() => void coverage.refetch()} disabled={coverage.isFetching}>
          {coverage.isFetching ? t("mediaServerCoverage.checking") : data ? t("mediaServerCoverage.recheck") : t("mediaServerCoverage.check")}
        </Button>
      </div>
      {!data && !coverage.isError && <p className="text-meta text-ink-3">{t("mediaServerCoverage.intro")}</p>}
      {coverage.isError && <p role="alert" className="text-meta text-danger">{coverage.error instanceof Error ? coverage.error.message : t("mediaServerCoverage.failed")}</p>}
      {data && summary && (
        <>
          <p role="status" className="text-meta text-ink-2">
            {t("mediaServerCoverage.summary", { covered: summary.covered, partial: summary.partial, unlinked: summary.unlinked, total: data.roots.length })}
          </p>
          {data.noOverlap && (
            <p className="flex items-start gap-1.5 border-l-4 border-warning bg-warning/10 px-3 py-2 text-meta text-warning">
              <UiIcon name="warning" />
              {data.mappings === 0 ? t("mediaServerCoverage.noOverlapNoMappings") : t("mediaServerCoverage.noOverlap")}
            </p>
          )}
          {data.roots.length === 0 ? (
            <p className="text-meta text-ink-3">{t("mediaServerCoverage.noRoots")}</p>
          ) : (
            <ul className="grid gap-1.5" aria-label={t("mediaServerCoverage.list", { name: server.name })}>
              {data.roots.map((root) => (
                <li key={root.path} className="grid gap-0.5 border-b border-rule pb-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="break-all text-ui text-ink">{root.label ? `${root.label} — ${root.path}` : root.path}</span>
                    <StateChip tone={root.state === "covered" ? "success" : root.state === "partial" ? "warning" : "danger"}>
                      {t(`mediaServerCoverage.state.${root.state}` as MessageKey)}
                    </StateChip>
                  </div>
                  {root.libraries.length > 0 ? (
                    <p className="text-meta text-ink-3">
                      {t("mediaServerCoverage.libraries", { names: root.libraries.map((library) => library.name).join(", ") })}
                    </p>
                  ) : (
                    <p className="text-meta text-warning">{t("mediaServerCoverage.unlinkedHint")}</p>
                  )}
                  {root.libraries.filter((library) => library.kindMismatch).map((library) => (
                    <p key={library.id} className="text-meta text-warning">
                      {t("mediaServerCoverage.kindMismatch", { name: library.name, kind: library.kind ?? "?", domain: root.domain ?? "?" })}
                    </p>
                  ))}
                </li>
              ))}
            </ul>
          )}
          {data.otherLibraries.length > 0 && (
            <p className="text-meta text-ink-3">{t("mediaServerCoverage.other", { names: data.otherLibraries.map((library) => library.name).join(", ") })}</p>
          )}
          {mappingSuggestions(data).length > 0 && (
            <section aria-labelledby={`mapping-suggestions-${server.id}`} className="grid gap-1 rounded-panel border border-rule p-2">
              <h5 id={`mapping-suggestions-${server.id}`} className="text-meta font-medium text-ink-2">
                {t("mediaServerCoverage.suggestions")}
              </h5>
              <ul className="grid gap-1">
                {mappingSuggestions(data).map((entry) => (
                  <li key={`${entry.serverPath}|${entry.mediarrPath}`} className="grid gap-0.5 text-meta">
                    <span className="break-all text-ink">
                      {t("mediaServerCoverage.suggestion", { server: entry.serverPath, mediarr: entry.mediarrPath })}
                    </span>
                    <span className="break-all text-ink-3">
                      {t("mediaServerCoverage.suggestionRoots", { roots: entry.roots.join(", "), tail: entry.sharedTail })}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="text-meta text-ink-3">{t("mediaServerCoverage.suggestionConfirm")}</p>
            </section>
          )}
          <p className="text-meta text-ink-3">{t("mediaServerCoverage.mappingHint")}</p>
        </>
      )}
    </div>
  );
}

function LiveSessions({ server }: { server: ServerRow }) {
  const live = useQuery({
    queryKey: ["integrations", server.id, "live-sessions"],
    queryFn: () => api<{ kind: string; checkedAt: string; sessions: LiveSession[] }>(`/integrations/${encodeURIComponent(server.id)}/live-sessions`),
    enabled: false,
    retry: false,
  });
  const data = live.data;
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="text-ui font-semibold">{t("mediaServerLive.title")}</h4>
        <Button onClick={() => void live.refetch()} disabled={live.isFetching}>
          {live.isFetching ? t("mediaServerLive.loading") : data ? t("mediaServerLive.refresh") : t("mediaServerLive.load")}
        </Button>
        {data && <span className="text-meta text-ink-3">{t("mediaServerLive.checkedAt", { at: formatDateTime(data.checkedAt) })}</span>}
      </div>
      {live.isError && <p role="alert" className="text-meta text-danger">{live.error instanceof Error ? live.error.message : t("mediaServerLive.failed")}</p>}
      {data && data.sessions.length === 0 && <p role="status" className="text-meta text-ink-3">{t("mediaServerLive.none")}</p>}
      {data && data.sessions.length > 0 && (
        <ul className="grid gap-2" aria-label={t("mediaServerLive.list", { name: server.name })}>
          {data.sessions.map((session, index) => {
            const title = sessionTitle(session);
            return (
              <li key={index} className="grid gap-1 rounded-control border border-rule px-3 py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-ink">{title ?? t("mediaServerLive.titleHidden")}</span>
                  <StateChip tone={decisionTone(session.decision)}>
                    {session.decision ? t(`mediaServerLive.decision.${session.decision}` as MessageKey) : t("mediaServerLive.decision.unknown")}
                  </StateChip>
                  {session.state && <StateChip tone="neutral">{t(`mediaServerLive.state.${session.state}` as MessageKey)}</StateChip>}
                </div>
                <p className="text-meta text-ink-3">
                  {t("mediaServerLive.who", { user: session.user ?? t("mediaServerLive.unknown"), player: session.player ?? t("mediaServerLive.unknown") })}
                  {" · "}
                  {session.resolution || session.bitrateKbps
                    ? t("mediaServerLive.quality", { resolution: session.resolution ?? "?", bitrate: session.bitrateKbps ? t("mediaServerLive.mbps", { value: (session.bitrateKbps / 1000).toFixed(1) }) : "?" })
                    : t("mediaServerLive.qualityUnknown")}
                </p>
                {transcodeExplanation(session).map((line) => (
                  <p key={`${line.key}-${line.vars?.code ?? ""}`} className="text-meta text-ink-2">{t(line.key as MessageKey, line.vars)}</p>
                ))}
              </li>
            );
          })}
        </ul>
      )}
      {data?.kind === "plex" && data.sessions.some((session) => session.decision === "transcode") && (
        <p className="text-meta text-ink-3">{t("mediaServerLive.plexNoReason")}</p>
      )}
    </div>
  );
}

/**
 * ST078 + FE049 — per configured media server: which server library covers each Mediarr root
 * folder, and who is watching now and why it transcodes. Both are read-only reads of the server
 * and only run when asked, so opening the page sends nothing extra to the media server.
 */
export function MediaServerInsights({ servers }: { servers: readonly ServerRow[] }) {
  const headingId = useId();
  const enabled = servers.filter((server) => server.enabled);
  if (enabled.length === 0) return null;
  return (
    <section aria-labelledby={headingId} className="mt-4 grid gap-4 rounded-panel border border-rule bg-raised p-4">
      <h3 id={headingId} className="text-ui font-semibold">{t("mediaServerInsights.title")}</h3>
      {enabled.map((server) => (
        <div key={server.id} className="grid gap-4 border-t border-rule pt-3 first:border-t-0 first:pt-0">
          <p className="text-ui font-medium text-ink-2">{server.name}</p>
          <RootCoverage server={server} />
          <LiveSessions server={server} />
        </div>
      ))}
      <TranscodeProblems />
    </section>
  );
}
