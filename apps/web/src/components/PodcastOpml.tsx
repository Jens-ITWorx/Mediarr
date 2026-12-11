import { useState, type ChangeEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, ApiRequestError } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { buildOpml, classifyOpmlFeeds, OPML_MAX_BYTES, parseOpml, type OpmlFeed } from "../lib/podcast-opml.js";
import { t } from "../i18n/messages.js";
import { Button, StateChip, TextInput } from "./ui/index.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";

type RowState = { kind: "pending" } | { kind: "present" } | { kind: "added" } | { kind: "error"; message: string };

/**
 * OM085: import subscriptions from an OPML file (each feed reported as added, already present or
 * failed) and export the current subscriptions as OPML. Import uses the guarded subscribe route,
 * one feed at a time, so Observe blocks it exactly like a manual subscribe.
 */
export function PodcastOpml({ shows }: { shows: readonly { title: string; feedUrl: string }[] }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  // Read only while the dialog is open, so the library page fires no extra request on load.
  const observe = useObserveMode({ enabled: open });
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState<{ feed: OpmlFeed; state: RowState }[]>([]);
  const [skipped, setSkipped] = useState(0);
  const [running, setRunning] = useState(false);

  const exportOpml = () => {
    const blob = new Blob([buildOpml(shows, new Date().toISOString())], { type: "text/x-opml" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "mediarr-podcasts.opml";
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };

  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    setError(null);
    setRows([]);
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > OPML_MAX_BYTES) {
      setError(t("podcastOpml.reason.tooLarge"));
      return;
    }
    const parsed = parseOpml(await file.text());
    if (!parsed.ok) {
      setError(t(`podcastOpml.reason.${parsed.reason}`));
      return;
    }
    const split = classifyOpmlFeeds(parsed.feeds, shows.map((show) => show.feedUrl));
    setSkipped(parsed.skipped);
    setRows([
      ...split.toAdd.map((feed) => ({ feed, state: { kind: "pending" } as RowState })),
      ...split.present.map((feed) => ({ feed, state: { kind: "present" } as RowState })),
    ]);
  };

  const importAll = async () => {
    setRunning(true);
    try {
      for (let index = 0; index < rows.length; index++) {
        if (rows[index]!.state.kind !== "pending") continue;
        const feed = rows[index]!.feed;
        let state: RowState;
        try {
          await api("/podcasts", {
            method: "POST",
            body: JSON.stringify({ feedUrl: feed.url, backfill: false, monitored: true }),
          });
          state = { kind: "added" };
        } catch (cause) {
          state =
            cause instanceof ApiRequestError && cause.status === 409
              ? { kind: "present" }
              : { kind: "error", message: cause instanceof Error ? cause.message : String(cause) };
        }
        setRows((current) => current.map((row, i) => (i === index ? { ...row, state } : row)));
      }
    } finally {
      setRunning(false);
      void qc.invalidateQueries({ queryKey: ["podcasts"] });
    }
  };

  const pending = rows.filter((row) => row.state.kind === "pending").length;
  const chip = (state: RowState) =>
    state.kind === "added" ? (
      <StateChip tone="success">{t("podcastOpml.added")}</StateChip>
    ) : state.kind === "present" ? (
      <StateChip tone="neutral">{t("podcastOpml.present")}</StateChip>
    ) : state.kind === "error" ? (
      <StateChip tone="danger">{t("podcastOpml.error")}</StateChip>
    ) : (
      <StateChip tone="wanted">{t("podcastOpml.toAdd")}</StateChip>
    );

  return (
    <>
      <Button variant="secondary" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {t("podcastOpml.open")}
      </Button>
      <WorkspaceDialog
        open={open}
        onClose={() => {
          if (!running) setOpen(false);
        }}
        closeDisabled={running}
        {...{ title: t("podcastOpml.title") }}
        description={t("podcastOpml.description")}
      >
        <div className="grid gap-4">
          <section aria-labelledby="opml-export" className="grid gap-2">
            <h3 id="opml-export" className="text-ui font-semibold">{t("podcastOpml.exportTitle")}</h3>
            <p className="text-meta text-ink-3">{t("podcastOpml.exportHint", { count: shows.length })}</p>
            <div>
              <Button variant="secondary" disabled={shows.length === 0} onClick={exportOpml}>
                {t("podcastOpml.export")}
              </Button>
            </div>
          </section>
          <section aria-labelledby="opml-import" className="grid gap-2 border-t border-rule pt-3">
            <h3 id="opml-import" className="text-ui font-semibold">{t("podcastOpml.importTitle")}</h3>
            <p className="text-meta text-ink-3">{t("podcastOpml.importHint")}</p>
            <label className="grid gap-1 text-meta text-ink-2">
              <span>{t("podcastOpml.file")}</span>
              <TextInput
                type="file"
                accept=".opml,.xml,text/x-opml,text/xml,application/xml"
                onChange={(event) => void onFile(event)}
                disabled={running}
                className="w-auto"
              />
            </label>
            {error && <p role="alert" className="text-meta text-danger">{error}</p>}
            {rows.length > 0 && (
              <>
                <p role="status" className="text-meta text-ink-2">
                  {t("podcastOpml.summary", {
                    total: rows.length,
                    toAdd: pending,
                    present: rows.filter((row) => row.state.kind === "present").length,
                    added: rows.filter((row) => row.state.kind === "added").length,
                    failed: rows.filter((row) => row.state.kind === "error").length,
                  })}
                  {skipped > 0 ? ` ${t("podcastOpml.skipped", { count: skipped })}` : ""}
                </p>
                <ul aria-label={t("podcastOpml.list")} className="grid max-h-80 gap-1 overflow-y-auto">
                  {rows.map((row) => (
                    <li key={row.feed.url} className="flex flex-wrap items-center justify-between gap-2 border-b border-rule py-1.5">
                      <span className="min-w-0 break-words text-ui">
                        {row.feed.title ?? row.feed.url}
                        {row.feed.title && <span className="block break-all text-meta text-ink-3">{row.feed.url}</span>}
                        {row.state.kind === "error" && <span className="block text-meta text-danger">{row.state.message}</span>}
                      </span>
                      {chip(row.state)}
                    </li>
                  ))}
                </ul>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="primary"
                    disabled={pending === 0 || running || !observe.mutationsAllowed}
                    onClick={() => importAll()}
                  >
                    {t("podcastOpml.import", { count: pending })}
                  </Button>
                  {observe.observing && <span className="text-meta text-ink-3">{t("podcastOpml.observe")}</span>}
                </div>
              </>
            )}
          </section>
        </div>
      </WorkspaceDialog>
    </>
  );
}
