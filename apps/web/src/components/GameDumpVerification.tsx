import { useState, type ChangeEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatDateTime, formatNumber } from "../lib/format.js";
import {
  DUMP_TONE,
  datImportReasonKey,
  dumpSummary,
  needsHashing,
  type DatImportResult,
  type DumpCheckResponse,
  type GameDat,
} from "../lib/game-dump.js";
import { t, type MessageKey } from "../i18n/messages.js";
import { Button, StateChip, TextInput } from "./ui/index.js";

const MAX_DAT_BYTES = 48 * 1024 * 1024;

/**
 * OM092 — verify this game's files against No-Intro / Redump DAT files the operator imports from
 * a local file (nothing is downloaded). Hashing only reads the files. Loads when opened.
 */
export function GameDumpVerification({ gameId, mutationsDisabled }: { gameId: string; mutationsDisabled: boolean }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [importResult, setImportResult] = useState<DatImportResult | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const check = useQuery({
    queryKey: ["games", gameId, "dump-check"],
    queryFn: () => api<DumpCheckResponse>(`/games/${encodeURIComponent(gameId)}/dump-check`),
    enabled: open,
    refetchInterval: (query) => (query.state.data?.running ? 2000 : false),
  });
  const dats = useQuery({
    queryKey: ["games", "dats"],
    queryFn: () => api<{ dats: GameDat[] }>("/games/dats"),
    enabled: open,
  });
  const start = useMutation({
    mutationFn: () => api<{ running: boolean }>(`/games/${encodeURIComponent(gameId)}/dump-check`, { method: "POST" }),
    onSettled: () => void qc.invalidateQueries({ queryKey: ["games", gameId, "dump-check"] }),
  });
  const importDat = useMutation({
    mutationFn: (input: { fileName: string; content: string }) =>
      api<DatImportResult>("/games/dats", { method: "POST", body: JSON.stringify(input) }),
    onSuccess: (result) => setImportResult(result),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["games", "dats"] });
      void qc.invalidateQueries({ queryKey: ["games", gameId, "dump-check"] });
    },
  });
  const onFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    setFileError(null);
    setImportResult(null);
    if (!file) return;
    if (file.size > MAX_DAT_BYTES) {
      setFileError(t("gameDump.fileTooLarge"));
      return;
    }
    importDat.mutate({ fileName: file.name.slice(0, 255), content: await file.text() });
  };
  const data = check.data;
  const summary = data ? dumpSummary(data.rows) : null;
  return (
    <details className="mt-5 border-y border-rule py-2" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-ui font-medium">{t("gameDump.title")}</summary>
      <div className="mt-3 grid gap-3 text-ui">
        <p className="max-w-3xl text-meta text-ink-3">{t("gameDump.intro")}</p>
        {check.isPending && open ? (
          <p role="status" className="text-ink-3">{t("common.loading")}</p>
        ) : check.isError ? (
          <p role="alert" className="text-danger">{t("gameDump.loadFailed")}</p>
        ) : data ? (
          <>
            {data.datCount === 0 && <p className="border-l-4 border-warning bg-warning/10 px-3 py-2 text-meta text-warning">{t("gameDump.noDats")}</p>}
            {summary && data.datCount > 0 && (
              <p role="status" className="text-meta text-ink-2">{t("gameDump.summary", { verified: summary.verified, mismatch: summary.mismatch, unknown: summary.unknown })}</p>
            )}
            <ul className="grid gap-1.5" aria-label={t("gameDump.list")}>
              {data.rows.map((row) => (
                <li key={row.editionId} className="flex flex-wrap items-center justify-between gap-2 border-b border-rule pb-1.5">
                  <div className="min-w-0">
                    <p className="break-all text-ink">{row.name ?? t("gameDump.noFile")}</p>
                    {row.knownName && (
                      <p className="text-meta text-ink-3">
                        {row.state === "verified" ? t("gameDump.knownAs", { name: row.knownName, dat: row.datName ?? "" }) : t("gameDump.expectedAs", { name: row.knownName, dat: row.datName ?? "" })}
                      </p>
                    )}
                    {row.checkedAt && <p className="text-meta text-ink-3">{t("gameDump.checkedAt", { at: formatDateTime(row.checkedAt) })}</p>}
                  </div>
                  <StateChip tone={DUMP_TONE[row.state]}>{t(`gameDump.state.${row.state}` as MessageKey)}</StateChip>
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                onClick={() => start.mutate()}
                disabled={mutationsDisabled || data.running || start.isPending || !needsHashing(data.rows)}
                aria-describedby={mutationsDisabled ? "game-dump-disabled" : undefined}
              >
                {data.running ? t("gameDump.running") : t("gameDump.check")}
              </Button>
              {!needsHashing(data.rows) && !data.running && <span className="text-meta text-ink-3">{t("gameDump.upToDate")}</span>}
              {mutationsDisabled && <span id="game-dump-disabled" className="text-meta text-ink-3">{t("gameDump.disabled")}</span>}
            </div>
            {start.error && <p role="alert" className="text-danger">{start.error instanceof Error ? start.error.message : t("gameDump.checkFailed")}</p>}
          </>
        ) : null}

        <div className="grid gap-2 border-t border-rule pt-3">
          <h3 className="text-ui font-semibold">{t("gameDump.datTitle")}</h3>
          <p className="text-meta text-ink-3">{t("gameDump.datIntro")}</p>
          {dats.data && dats.data.dats.length > 0 && (
            <ul className="grid gap-1 text-meta text-ink-2" aria-label={t("gameDump.datList")}>
              {dats.data.dats.map((dat) => (
                <li key={dat.id}>
                  {t("gameDump.datRow", { name: dat.name, version: dat.version ?? "—", count: formatNumber(dat.romCount), source: t(`gameDump.source.${dat.source}` as MessageKey) })}
                </li>
              ))}
            </ul>
          )}
          <label className="grid gap-1 text-meta text-ink-2">
            <span>{t("gameDump.datFile")}</span>
            <TextInput
              type="file"
              accept=".dat,.xml,text/xml,application/xml"
              onChange={(event) => void onFile(event)}
              disabled={mutationsDisabled || importDat.isPending}
              className="w-auto"
            />
          </label>
          {importDat.isPending && <p role="status" className="text-meta text-ink-3">{t("gameDump.importing")}</p>}
          {fileError && <p role="alert" className="text-meta text-danger">{fileError}</p>}
          {importDat.error && <p role="alert" className="text-meta text-danger">{importDat.error instanceof Error ? importDat.error.message : t("gameDump.importReason.other")}</p>}
          {importResult?.ok === false && <p role="alert" className="text-meta text-danger">{t(datImportReasonKey(importResult.reason) as MessageKey)}</p>}
          {importResult?.ok === true && (
            <p role="status" className="text-meta text-success">
              {t(importResult.dat.replaced ? "gameDump.imported.replaced" : "gameDump.imported", { name: importResult.dat.name, count: formatNumber(importResult.dat.romCount) })}
            </p>
          )}
        </div>
      </div>
    </details>
  );
}
