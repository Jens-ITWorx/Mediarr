import { useState, type ChangeEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import {
  CSV_MAX_BYTES,
  matchReadingList,
  parseReadingList,
  type LibraryWorkRef,
  type MatchResult,
  type ReadingListEntry,
} from "../lib/book-list-import.js";
import { t } from "../i18n/messages.js";
import { Button, StateChip, TextInput } from "./ui/index.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";

export interface ImportableWork extends LibraryWorkRef {
  authorId: string;
  authorMonitored: boolean;
}

type Row = { entry: ReadingListEntry; result: MatchResult; followed?: "done" | "failed" };

/**
 * OM039: import a Goodreads or Hardcover CSV, see per row found / doubt / not found against the
 * library, and follow the found works through the guarded per-work monitoring route.
 */
export function BookListImport({ works }: { works: readonly ImportableWork[] }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const observe = useObserveMode({ enabled: open });
  const [rows, setRows] = useState<Row[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const byId = new Map(works.map((work) => [work.workId, work]));

  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    setError(null);
    setRows([]);
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > CSV_MAX_BYTES) {
      setError(t("bookListImport.reason.tooLarge"));
      return;
    }
    const parsed = parseReadingList(await file.text());
    if (!parsed.ok) {
      setError(t(`bookListImport.reason.${parsed.reason}`));
      return;
    }
    setRows(matchReadingList(parsed.entries, works));
  };

  const toFollow = rows.filter(
    (row): row is Row & { result: { state: "found"; work: LibraryWorkRef } } =>
      row.result.state === "found" && !row.result.work.monitored && row.followed !== "done"
  );
  const followFound = async () => {
    setRunning(true);
    try {
      for (const row of toFollow) {
        const work = byId.get(row.result.work.workId);
        let outcome: "done" | "failed" = "failed";
        if (work) {
          try {
            await api(`/books/works/${encodeURIComponent(work.workId)}/monitoring`, {
              method: "PUT",
              body: JSON.stringify({
                expectedMonitored: work.monitored,
                expectedAuthorId: work.authorId,
                expectedAuthorMonitored: work.authorMonitored,
                monitored: true,
              }),
            });
            outcome = "done";
          } catch {
            outcome = "failed";
          }
        }
        setRows((current) => current.map((item) => (item === row ? { ...item, followed: outcome } : item)));
      }
    } finally {
      setRunning(false);
      void qc.invalidateQueries({ queryKey: ["books"] });
    }
  };

  const count = (state: MatchResult["state"]) => rows.filter((row) => row.result.state === state).length;
  return (
    <>
      <Button variant="secondary" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {t("bookListImport.open")}
      </Button>
      <WorkspaceDialog
        open={open}
        onClose={() => {
          if (!running) setOpen(false);
        }}
        closeDisabled={running}
        {...{ title: t("bookListImport.heading") }}
        description={t("bookListImport.description")}
      >
        <div className="grid gap-3">
          <label className="grid gap-1 text-meta text-ink-2">
            <span>{t("bookListImport.file")}</span>
            <TextInput type="file" accept=".csv,text/csv" onChange={(event) => void onFile(event)} disabled={running} className="w-auto" />
          </label>
          {error && <p role="alert" className="text-meta text-danger">{error}</p>}
          {rows.length > 0 && (
            <>
              <p role="status" className="text-meta text-ink-2">
                {t("bookListImport.summary", { total: rows.length, found: count("found"), doubt: count("doubt"), notFound: count("notFound") })}
              </p>
              <ul aria-label={t("bookListImport.list")} className="grid max-h-96 gap-1 overflow-y-auto">
                {rows.map((row, index) => (
                  <li key={`${index}:${row.entry.title}`} className="flex flex-wrap items-center justify-between gap-2 border-b border-rule py-1.5">
                    <span className="min-w-0 break-words text-ui">
                      {row.entry.title}
                      <span className="block text-meta text-ink-3">
                        {[row.entry.author, row.entry.shelf].filter(Boolean).join(" · ")}
                        {row.result.state === "doubt" &&
                          ` · ${t("bookListImport.doubtWith", { names: row.result.candidates.map((c) => `${c.title} (${c.authorName})`).join(", ") })}`}
                      </span>
                    </span>
                    <span className="flex gap-1">
                      <StateChip tone={row.result.state === "found" ? "success" : row.result.state === "doubt" ? "warning" : "neutral"}>
                        {t(`bookListImport.state.${row.result.state}`)}
                      </StateChip>
                      {row.followed === "done" && <StateChip tone="wanted">{t("bookListImport.followed")}</StateChip>}
                      {row.followed === "failed" && <StateChip tone="danger">{t("bookListImport.followFailed")}</StateChip>}
                      {row.result.state === "found" && row.result.work.monitored && !row.followed && (
                        <StateChip tone="neutral">{t("bookListImport.alreadyFollowed")}</StateChip>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="text-meta text-ink-3">{t("bookListImport.notFoundHint")}</p>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="primary"
                  disabled={toFollow.length === 0 || running || !observe.mutationsAllowed}
                  onClick={() => followFound()}
                >
                  {t("bookListImport.follow", { count: toFollow.length })}
                </Button>
                {observe.observing && <span className="text-meta text-ink-3">{t("bookListImport.observe")}</span>}
              </div>
            </>
          )}
        </div>
      </WorkspaceDialog>
    </>
  );
}
