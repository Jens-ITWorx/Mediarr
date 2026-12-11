import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { Button, SectionLabel, SelectInput } from "./ui/index.js";
import { RepairPlanFlow } from "./IntegrityRepairPlans.js";
import { t } from "../i18n/messages.js";
import { formatDateTime } from "../lib/format.js";

interface DriftReport {
  serverItems: number;
  mediarrFiles: number;
  truncated: boolean;
  unmapped: boolean;
  unindexedRoots: string[];
  refreshable: boolean;
  missingOnServer: {
    count: number;
    sample: { resourceRef: string; title: string; path: string }[];
  };
  /** FE079 (optional on older servers): recent imports the server still does not list */
  recentNotVisible?: {
    count: number;
    pending: number;
    sample: { resourceRef: string; title: string; importedAt: string }[];
  };
  unknownToMediarr: { count: number; sample: { title: string; path: string }[] };
  metadataConflicts: {
    count: number;
    sample: {
      resourceRef: string;
      title: string;
      path: string;
      serverTitle: string;
      field: "tmdb" | "imdb";
      mediarr: string;
      server: string;
    }[];
  };
}

interface PlayStateReport {
  serverItems: number;
  recorded: number;
  played: number;
  withoutUserData: number;
  truncated: boolean;
}

const MEDIA_SERVERS = new Set(["plex", "jellyfin", "emby"]);

/**
 * On-demand media-server drift for Movies and Series episodes (master TODO 339): files the server
 * does not list, server items Mediarr does not know, and files the server matched to another
 * title. Read-only; the integrations list loads only when the panel is opened.
 */
export function MediaServerDrift() {
  const [open, setOpen] = useState(false);
  const [integrationId, setIntegrationId] = useState("");
  const [kind, setKind] = useState<"movie" | "episode">("movie");
  const servers = useQuery({
    queryKey: ["integrations"],
    queryFn: () =>
      api<{ integrations: { id: string; kind: string; name: string; enabled: boolean }[] }>(
        "/integrations"
      ),
    enabled: open,
  });
  const choices = (servers.data?.integrations ?? []).filter((row) => MEDIA_SERVERS.has(row.kind));
  const selected = integrationId || choices[0]?.id || "";
  const check = useMutation({
    mutationFn: (id: string) =>
      api<DriftReport>(`/integrations/${encodeURIComponent(id)}/media-server-drift?kind=${kind}`),
  });
  const report = check.data;
  const watched = useMutation({
    mutationFn: (id: string) =>
      api<PlayStateReport>(`/integrations/${encodeURIComponent(id)}/play-state?kind=${kind}`, {
        method: "POST",
      }),
  });
  const refresh = useMutation({
    mutationFn: (input: { id: string; paths: string[] }) =>
      api<{ queued: number }>(
        `/integrations/${encodeURIComponent(input.id)}/media-server-drift/refresh`,
        { method: "POST", body: JSON.stringify({ paths: input.paths }) }
      ),
  });
  return (
    <details
      className="mt-6 border-t border-rule pt-4"
      onToggle={(event) => setOpen((event.currentTarget as HTMLDetailsElement).open)}
    >
      <summary className="cursor-pointer">
        <SectionLabel>{t("mediaServerDrift.mediaServerDrift")}</SectionLabel>
      </summary>
      <p className="mt-1 text-ui text-ink-3">{t("mediaServerDrift.comparesTheMovieOrSeries")}</p>
      {servers.isError && (
        <p role="alert" className="mt-2 text-ui text-danger">{t("mediaServerDrift.couldNotLoadIntegrations", { message: servers.error.message })}
        </p>
      )}
      {servers.isSuccess && choices.length === 0 && (
        <p className="mt-2 text-ui text-ink-2">{t("mediaServerDrift.noMediaServerIsConfigured")}</p>
      )}
      {choices.length > 0 && (
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1 text-ui">{t("mediaServerDrift.mediaServer")}<SelectInput
              value={selected}
              onChange={(event) => setIntegrationId(event.target.value)}
            >
              {choices.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.name} ({row.kind})
                </option>
              ))}
            </SelectInput>
          </label>
          <label className="flex flex-col gap-1 text-ui">{t("mediaServerDrift.library")}<SelectInput
              value={kind}
              onChange={(event) => setKind(event.target.value as "movie" | "episode")}
            >
              <option value="movie">{t("mediaServerDrift.movies")}</option>
              <option value="episode">{t("mediaServerDrift.seriesEpisodes")}</option>
            </SelectInput>
          </label>
          <Button
            disabled={!selected || check.isPending}
            onClick={() => {
              refresh.reset();
              check.mutate(selected);
            }}
          >
            {check.isPending ? t("mediaServerDrift.checking") : t("mediaServerDrift.checkMediaServerDrift")}
          </Button>
          <Button
            variant="secondary"
            disabled={!selected || watched.isPending}
            onClick={() => watched.mutate(selected)}
          >
            {watched.isPending ? t("mediaServerDrift.reading") : t("mediaServerDrift.readWatchedState")}
          </Button>
        </div>
      )}
      {watched.isSuccess && (
        <p role="status" className="mt-2 text-ui text-ink-2">{(Boolean(watched.data.recorded === 1) ? t("mediaServerDrift.recordedWatchedStateForFile", { recorded: watched.data.recorded, played: watched.data.played, withoutUserData: watched.data.withoutUserData > 0 &&
            t("residual.value0_server_item_value1_carried_no_watched_state_f_83437f", { value0: watched.data.withoutUserData, value1: watched.data.withoutUserData === 1 ? "" : "s" }), truncated: watched.data.truncated && t("residual.the_server_library_is_larger_than_one_read_covers_d29f7b") }) : t("mediaServerDrift.recordedWatchedStateForFiles", { recorded: watched.data.recorded, played: watched.data.played, withoutUserData: watched.data.withoutUserData > 0 &&
            t("residual.value0_server_item_value1_carried_no_watched_state_f_83437f", { value0: watched.data.withoutUserData, value1: watched.data.withoutUserData === 1 ? "" : "s" }), truncated: watched.data.truncated && t("residual.the_server_library_is_larger_than_one_read_covers_d29f7b") }))}
        </p>
      )}
      {watched.isError && (
        <p role="alert" className="mt-2 text-ui text-danger">{t("mediaServerDrift.watchedStateCouldNotBe", { message: watched.error.message })}
        </p>
      )}
      {check.isError && (
        <p role="alert" className="mt-2 text-ui text-danger">{t("mediaServerDrift.theDriftCheckFailed", { message: check.error.message })}
        </p>
      )}
      {report && (
        <div role="status" className="mt-2 space-y-2 text-ui">
          <p>{(Boolean(report.serverItems === 1) ? (Boolean(report.mediarrFiles === 1) ? t("mediaServerDrift.theServerListsItemMediarr", { serverItems: report.serverItems, mediarrFiles: report.mediarrFiles, truncated: report.truncated &&
              t("residual.the_server_library_is_larger_than_one_check_reads_so_ef480a") }) : t("mediaServerDrift.theServerListsItemMediarr2", { serverItems: report.serverItems, mediarrFiles: report.mediarrFiles, truncated: report.truncated &&
              t("residual.the_server_library_is_larger_than_one_check_reads_so_ef480a") })) : (Boolean(report.mediarrFiles === 1) ? t("mediaServerDrift.theServerListsItemsMediarr", { serverItems: report.serverItems, mediarrFiles: report.mediarrFiles, truncated: report.truncated &&
              t("residual.the_server_library_is_larger_than_one_check_reads_so_ef480a") }) : t("mediaServerDrift.theServerListsItemsMediarr2", { serverItems: report.serverItems, mediarrFiles: report.mediarrFiles, truncated: report.truncated &&
              t("residual.the_server_library_is_larger_than_one_check_reads_so_ef480a") })))}
          </p>
          {report.unmapped && (
            <p className="text-warning">{t("mediaServerDrift.noneOfTheServerS")}</p>
          )}
          {!report.unmapped && report.unindexedRoots.length > 0 && (
            <p className="text-warning">{t("mediaServerDrift.theServerListsNothingUnder", { unindexedRoots: report.unindexedRoots.join(", "), value: report.unindexedRoots.length === 1 ? t("mediaServerDrift.it") : t("mediaServerDrift.them") })}</p>
          )}
          {report.recentNotVisible && (report.recentNotVisible.count > 0 || report.recentNotVisible.pending > 0) && (
            <section aria-label={t("uxHealth.visibility.region")}>
              <DriftList
                label={t("uxHealth.visibility.notVisible", { server: choices.find((row) => row.id === selected)?.name ?? t("uxHealth.visibility.server") })}
                count={report.recentNotVisible.count}
                rows={report.recentNotVisible.sample.map((row) => ({
                  key: `${row.resourceRef}|${row.importedAt}|${row.title}`,
                  text: t("uxHealth.visibility.row", { title: row.title, importedAt: formatDateTime(row.importedAt) }),
                  resourceRef: row.resourceRef,
                }))}
              />
              {report.recentNotVisible.pending > 0 && (
                <p className="text-ink-3">{t("uxHealth.visibility.pending", { count: report.recentNotVisible.pending })}</p>
              )}
            </section>
          )}
          <DriftList
            label={t("mediaServerDrift.notListedByTheMedia")}
            count={report.missingOnServer.count}
            rows={report.missingOnServer.sample.map((row) => ({
              key: row.path,
              text: row.path,
              resourceRef: row.resourceRef,
            }))}
          />
          {report.refreshable && report.missingOnServer.sample.length > 0 && (
            <div>
              <Button
                disabled={refresh.isPending || refresh.isSuccess}
                onClick={() =>
                  refresh.mutate({
                    id: selected,
                    paths: report.missingOnServer.sample.map((row) => row.path),
                  })
                }
              >
                {refresh.isPending
                  ? t("mediaServerDrift.askingTheServer")
                  : t("mediaServerDrift.askTheServerToRescan", { length: report.missingOnServer.sample.length })}
              </Button>
              {refresh.isSuccess && (
                <p className="mt-1 text-ink-2">{(Boolean(refresh.data.queued === 1) ? t("mediaServerDrift.queuedFileForARescan", { queued: refresh.data.queued }) : t("mediaServerDrift.queuedFilesForARescan", { queued: refresh.data.queued }))}</p>
              )}
              {refresh.isError && (
                <p role="alert" className="mt-1 text-danger">{t("mediaServerDrift.theRescanCouldNotBe", { message: refresh.error.message })}
                </p>
              )}
              <RepairPlanFlow
                findingClass="media-server.not-listed"
                target={{
                  integrationId: selected,
                  paths: report.missingOnServer.sample.map((row) => row.path),
                }}
                label={t("mediaServerDrift.filesNotListedByThe")}
              />
            </div>
          )}
          <DriftList
            label={t("mediaServerDrift.onTheMediaServerBut")}
            count={report.unknownToMediarr.count}
            rows={report.unknownToMediarr.sample.map((row) => ({
              key: row.path,
              text: `${row.title} — ${row.path}`,
            }))}
          />
          <DriftList
            label={t("mediaServerDrift.matchedToADifferentTitle")}
            count={report.metadataConflicts.count}
            rows={report.metadataConflicts.sample.map((row) => ({
              key: `${row.path}:${row.field}`,
              text: t("residual.value0_mediarr_value1_value2_server_value3_value4_86b72c", { value0: row.title, value1: row.field.toUpperCase(), value2: row.mediarr, value3: row.serverTitle, value4: row.server }),
              resourceRef: row.resourceRef,
            }))}
          />
        </div>
      )}
    </details>
  );
}

function EntityLink({ resourceRef }: { resourceRef: string }) {
  const [kind, id = ""] = resourceRef.split(":");
  return kind === "series" ? (
    <Link to="/series/$id" params={{ id }} className="text-accent underline">{t("mediaServerDrift.openSeries")}</Link>
  ) : (
    <Link to="/movie/$id" params={{ id }} className="text-accent underline">{t("mediaServerDrift.openMovie")}</Link>
  );
}

function DriftList({
  label,
  count,
  rows,
}: {
  label: string;
  count: number;
  rows: { key: string; text: string; resourceRef?: string }[];
}) {
  return (
    <div>
      <p className="font-medium">
        {label}: {count}
      </p>
      {rows.length > 0 && (
        <ul className="mt-1 space-y-1 text-meta text-ink-2">
          {rows.map((row) => (
            <li key={row.key} className="break-all">
              {row.text}
              {row.resourceRef && (
                <>
                  {" · "}
                  <EntityLink resourceRef={row.resourceRef} />
                </>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
