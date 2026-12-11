import { useId, useState } from "react";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { bulkAddBody, classifyBulkMatch, parseBulkList, type BulkEntry, type BulkHit, type BulkMatch } from "../lib/bulk-paste.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { Button, SelectInput, Toggle } from "./ui/index.js";

interface Row {
  entry: BulkEntry;
  match: BulkMatch | { state: "error" };
  /** tmdbId the operator chose (pre-filled only for a confident match) */
  choice: string;
  selected: boolean;
  outcome?: "added" | "existed" | "observe" | "failed";
}

const candidatesOf = (row: Row): BulkHit[] =>
  row.match.state === "confident" || row.match.state === "unsure" ? row.match.candidates : [];

/**
 * FE114: paste a list of titles or IMDb/TMDB links; Mediarr looks each one up with the normal
 * library search, pre-selects confident matches, leaves unsure ones for review, and adds the
 * selected titles one by one through the normal guarded add route.
 */
export function BulkPasteAdd({ domain, onAdded }: { domain: "movie" | "series"; onAdded: () => void }) {
  const textId = useId();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [rows, setRows] = useState<Row[] | null>(null);
  const [busy, setBusy] = useState<"lookup" | "add" | null>(null);
  const [progress, setProgress] = useState(0);

  const close = () => {
    if (busy) return;
    setOpen(false);
    setRows(null);
    setText("");
  };

  const lookup = async () => {
    const entries = parseBulkList(text);
    setBusy("lookup");
    const next: Row[] = [];
    for (const [index, entry] of entries.entries()) {
      setProgress(index + 1);
      try {
        const result = await api<{ results?: BulkHit[]; matchedBy?: string }>(
          `/library/search?domain=${domain}&q=${encodeURIComponent(entry.query)}${entry.year ? `&year=${entry.year}` : ""}`
        );
        const hits = (result.results ?? []).map((hit) => ({ tmdbId: String(hit.tmdbId), title: hit.title, year: hit.year ?? null, libraryId: hit.libraryId ?? null }));
        const match = classifyBulkMatch(entry, hits, Boolean(result.matchedBy));
        next.push({ entry, match, choice: match.state === "confident" ? match.hit.tmdbId : "", selected: match.state === "confident" });
      } catch {
        next.push({ entry, match: { state: "error" }, choice: "", selected: false });
      }
    }
    setRows(next);
    setBusy(null);
  };

  const add = async () => {
    if (!rows) return;
    setBusy("add");
    const next = [...rows];
    let added = 0;
    for (const [index, row] of next.entries()) {
      const hit = candidatesOf(row).find((candidate) => candidate.tmdbId === row.choice);
      if (!row.selected || !hit || row.outcome === "added" || row.outcome === "existed") continue;
      setProgress(index + 1);
      try {
        const result = await api<{ id: string; existed?: boolean }>(domain === "movie" ? "/movies" : "/series", {
          method: "POST",
          body: JSON.stringify(bulkAddBody(domain, hit)),
        });
        next[index] = { ...row, outcome: result.existed ? "existed" : "added" };
        if (!result.existed) added++;
      } catch (error) {
        const code = (error as { apiError?: { code?: string } }).apiError?.code;
        next[index] = { ...row, outcome: code === "EFFECT_DENIED" ? "observe" : "failed" };
        if (code === "EFFECT_DENIED") break; // Observe refuses every add; stop instead of repeating it
      }
      setRows([...next]);
    }
    setRows(next);
    setBusy(null);
    if (added > 0) onAdded();
  };

  const update = (index: number, patch: Partial<Row>) => setRows((current) => current && current.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  const selectedCount = rows?.filter((row) => row.selected && row.choice && !row.outcome).length ?? 0;
  const entryCount = parseBulkList(text).length;

  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)}>{t("bulkPaste.open")}</Button>
      <WorkspaceDialog
        open={open}
        onClose={close}
        closeDisabled={busy !== null}
        {...{ title: domain === "movie" ? t("bulkPaste.titleMovies") : t("bulkPaste.titleSeries") }}
        description={t("bulkPaste.description")}
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" onClick={close} disabled={busy !== null}>{t("bulkPaste.close")}</Button>
            {!rows ? (
              <Button onClick={() => void lookup()} disabled={busy !== null || entryCount === 0}>{t("bulkPaste.lookup", { count: entryCount })}</Button>
            ) : (
              <Button onClick={() => void add()} disabled={busy !== null || selectedCount === 0}>{t("bulkPaste.add", { count: selectedCount })}</Button>
            )}
          </div>
        }
      >
        {!rows && (
          <label htmlFor={textId} className="flex flex-col gap-1 text-meta text-ink-3">
            {t("bulkPaste.label")}
            <textarea
              id={textId}
              value={text}
              onChange={(event) => setText(event.target.value)}
              rows={10}
              disabled={busy !== null}
              placeholder={t("bulkPaste.placeholder")}
              className="w-full rounded-control border border-rule bg-canvas p-2 text-ui text-ink"
            />
          </label>
        )}
        {busy && <p role="status" className="mt-2 text-meta text-ink-3">{busy === "lookup" ? t("bulkPaste.lookingUp", { done: progress, total: entryCount }) : t("bulkPaste.adding", { done: progress })}</p>}
        {rows && (
          <ul className="divide-y divide-rule" aria-label={t("bulkPaste.results")}>
            {rows.map((row, index) => {
              const candidates = candidatesOf(row);
              return (
                <li key={`${row.entry.query}|${row.entry.year ?? ""}`} className="flex flex-wrap items-center gap-2 py-2">
                  <span className="min-w-40 flex-1 text-ui text-ink">{row.entry.line}</span>
                  {row.match.state === "inLibrary" && <span className="text-meta text-ink-3">{t("bulkPaste.inLibrary")}</span>}
                  {row.match.state === "notFound" && <span className="text-meta text-ink-3">{t("bulkPaste.notFound")}</span>}
                  {row.match.state === "error" && <span className="text-meta text-danger">{t("bulkPaste.lookupFailed")}</span>}
                  {candidates.length > 0 && (
                    <>
                      {row.match.state === "unsure" && <span className="text-meta text-warning">{t("bulkPaste.unsure")}</span>}
                      <SelectInput
                        aria-label={t("bulkPaste.chooseFor", { line: row.entry.line })}
                        value={row.choice}
                        disabled={busy !== null || Boolean(row.outcome)}
                        onChange={(event) => update(index, { choice: event.target.value, selected: event.target.value !== "" })}
                      >
                        <option value="">{t("bulkPaste.choose")}</option>
                        {candidates.map((hit) => (
                          <option key={hit.tmdbId} value={hit.tmdbId}>{hit.year ? `${hit.title} (${hit.year})` : hit.title}</option>
                        ))}
                      </SelectInput>
                      <Toggle
                        id={`${textId}-row-${index}`}
                        label={t("bulkPaste.include")}
                        checked={row.selected}
                        disabled={busy !== null || !row.choice || Boolean(row.outcome)}
                        onChange={(checked) => update(index, { selected: checked })}
                      />
                    </>
                  )}
                  {row.outcome && (
                    <span role="status" className={`text-meta ${row.outcome === "added" || row.outcome === "existed" ? "text-success" : "text-danger"}`}>
                      {t(`bulkPaste.outcome.${row.outcome}`)}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </WorkspaceDialog>
    </>
  );
}
