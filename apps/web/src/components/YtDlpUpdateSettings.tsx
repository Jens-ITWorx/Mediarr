import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { Button, StateChip } from "./ui/index.js";
import { t } from "../i18n/messages.js";

interface YtDlpUpdateStatus {
  autoUpdate: boolean;
  bundledVersion: string | null;
  activeVersion: string | null;
  activeSource: "updated" | "previous" | "bundled";
  latestSeen: string | null;
  lastCheckAt: string | null;
  lastResult: "installed" | "current" | "skipped-prerelease" | "disabled" | "failed" | null;
  lastError: string | null;
  blocked: string | null;
}

const SOURCE_LABEL: Record<YtDlpUpdateStatus["activeSource"], string> = {
  updated: "verified update",
  previous: "previous verified update",
  bundled: "bundled release",
};

const RESULT_LABEL: Record<NonNullable<YtDlpUpdateStatus["lastResult"]>, string> = {
  installed: "installed a new release",
  current: "already up to date",
  "skipped-prerelease": "latest release is a prerelease; skipped",
  disabled: "automatic updates are off",
  failed: "failed; still using the last good binary",
};

/**
 * yt-dlp version strategy (TODO 317): a weekly verified update into appdata, with the bundled
 * pinned release as fallback. Admin only.
 */
export function YtDlpUpdateSettings() {
  const session = useSession();
  const qc = useQueryClient();
  // After "Update now": poll until the job records a new check, for at most two minutes.
  const [waiting, setWaiting] = useState<{ since: string | null; until: number } | null>(null);
  const admin = session.data?.user.role === "admin";
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ["creator-extractor-updates"] });
    void qc.invalidateQueries({ queryKey: ["creator-extractor"] });
  };
  const runNow = useMutation({
    mutationFn: () => api<{ queued: boolean }>("/creators/extractor/updates/run", { method: "POST" }),
    onSuccess: () => {
      setWaiting({ since: status.data?.lastCheckAt ?? null, until: Date.now() + 120_000 });
      refresh();
    },
  });
  const toggle = useMutation({
    mutationFn: (autoUpdate: boolean) =>
      api("/creators/extractor/updates/settings", {
        method: "PUT",
        body: JSON.stringify({ autoUpdate }),
      }),
    onSuccess: refresh,
  });
  const status = useQuery({
    queryKey: ["creator-extractor-updates"],
    queryFn: () => api<YtDlpUpdateStatus>("/creators/extractor/updates"),
    enabled: admin,
    refetchInterval: (query) =>
      waiting &&
      Date.now() < waiting.until &&
      (query.state.data?.lastCheckAt ?? null) === waiting.since
        ? 5000
        : false,
  });
  if (!admin) return null;
  const data = status.data;
  return (
    <section aria-label={t("ytDlpUpdateSettings.ytDlpUpdates")} className="mt-3 rounded-panel border border-rule p-3 text-ui">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold">{t("ytDlpUpdateSettings.ytDlpUpdates")}</span>
        {data && (
          <StateChip tone={data.activeSource === "bundled" ? "neutral" : "success"}>
            {t("ytDlpUpdateSettings.active", { activeVersion: data.activeVersion ?? t("comicsPage.unknown"), value: SOURCE_LABEL[data.activeSource] })}
          </StateChip>
        )}
        {data && <span className="text-ink-3">{t("ytDlpUpdateSettings.bundled", { bundledVersion: data.bundledVersion ?? t("comicsPage.unknown") })}</span>}
      </div>
      {status.isPending && <p role="status" className="mt-2">{t("ytDlpUpdateSettings.loadingUpdateStatus")}</p>}
      {status.error && (
        <p role="alert" className="mt-2 text-danger">{t("ytDlpUpdateSettings.couldNotLoadTheUpdate", { message: status.error.message })}
        </p>
      )}
      {data && (
        <div className="mt-2 grid gap-2">
          <p className="text-ink-3">{t("ytDlpUpdateSettings.onceAWeekMediarrInstalls")}</p>
          <p>{t("ytDlpUpdateSettings.lastCheck", { value: data.lastCheckAt ? formatDateTime(data.lastCheckAt) : t("desiredState.never"), lastResult: data.lastResult && ` — ${RESULT_LABEL[data.lastResult]}`, latestSeen: data.latestSeen && t("residual.latest_value0_28043f", { value0: data.latestSeen }) })}
          </p>
          {data.lastResult === "failed" && data.lastError && (
            <p role="alert" className="text-warning">
              {data.lastError}
            </p>
          )}
          {data.blocked && (
            <p role="status" className="border-l-2 border-warning pl-3 text-warning">{t("ytDlpUpdateSettings.updatesAreBlockedInThe", { blocked: data.blocked })}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={data.autoUpdate}
                disabled={toggle.isPending || data.blocked !== null}
                onChange={(event) => toggle.mutate(event.target.checked)}
              />{t("ytDlpUpdateSettings.updateAutomaticallyEveryWeek")}</label>
            <Button
              onClick={() => runNow.mutate()}
              disabled={runNow.isPending || data.blocked !== null}
            >{t("ytDlpUpdateSettings.updateNow")}</Button>
          </div>
          {runNow.isSuccess && (
            <p role="status" className="text-ink-3">{t("ytDlpUpdateSettings.updateCheckQueuedThisStatus")}</p>
          )}
          {runNow.error && <p role="alert" className="text-danger">{t("ytDlpUpdateSettings.couldNotQueueTheUpdate", { message: runNow.error.message })}</p>}
          {toggle.error && <p role="alert" className="text-danger">{t("ytDlpUpdateSettings.couldNotSave", { message: toggle.error.message })}</p>}
        </div>
      )}
    </section>
  );
}
