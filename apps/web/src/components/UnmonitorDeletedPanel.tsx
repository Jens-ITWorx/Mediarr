import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiRequestError, api } from "../lib/api.js";
import { Panel, Toggle } from "./ui/index.js";
import { t } from "../i18n/messages.js";

interface Settings {
  movies: boolean;
  episodes: boolean;
}

/**
 * Radarr/Sonarr "Unmonitor deleted" (ledger #269 G6). Off by default: a file that disappears
 * outside Mediarr is then searched for again. When on, the library integrity scan unmonitors the
 * movie or episode once no other file backs it. Nothing is ever deleted by this option.
 */
export function UnmonitorDeletedPanel() {
  const qc = useQueryClient();
  const settings = useQuery({
    queryKey: ["library-unmonitor-deleted"],
    retry: false,
    queryFn: () => api<Settings>("/library/unmonitor-deleted"),
  });
  const save = useMutation({
    mutationFn: (next: Settings) =>
      api<Settings>("/library/unmonitor-deleted", { method: "PUT", body: JSON.stringify(next) }),
    onSuccess: (data) => qc.setQueryData(["library-unmonitor-deleted"], data),
  });
  const current = settings.data;
  const busy = !current || save.isPending;
  return (
    <div className="mt-3">
      <Panel
        title={t("unmonitorDeletedPanel.unmonitorDeletedFiles")}
        description={t("unmonitorDeletedPanel.whenTheLibraryScanFinds")}
      >
        {settings.isError ? (
          <p role="alert" className="text-ui text-danger">
            {settings.error instanceof ApiRequestError
              ? settings.error.message
              : t("unmonitorDeletedPanel.theSettingCouldNotBe")}
          </p>
        ) : (
          <div className="flex flex-wrap gap-6">
            <Toggle
              id="unmonitor-deleted-movies"
              label={t("unmonitorDeletedPanel.unmonitorDeletedMovies")}
              checked={current?.movies ?? false}
              disabled={busy}
              onChange={(movies) => current && save.mutate({ ...current, movies })}
            />
            <Toggle
              id="unmonitor-deleted-episodes"
              label={t("unmonitorDeletedPanel.unmonitorDeletedEpisodes")}
              checked={current?.episodes ?? false}
              disabled={busy}
              onChange={(episodes) => current && save.mutate({ ...current, episodes })}
            />
          </div>
        )}
        {save.isError && (
          <p role="alert" className="mt-2 text-ui text-danger">
            {save.error instanceof ApiRequestError ? save.error.message : t("unmonitorDeletedPanel.savingFailed")}
          </p>
        )}
      </Panel>
    </div>
  );
}
