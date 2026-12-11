import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { confirmDestructive } from "./ConfirmHost.js";

interface DefinitionRow {
  id: string;
  name: string;
  sourceUrl: string | null;
  sha256: string;
  importedAt: string;
  valid: boolean;
  errors: string[];
  inUse: boolean;
}
interface SyncReport {
  created: string[];
  updated: string[];
  unchanged: string[];
  invalid: { id: string; errors: string[] }[];
  failed: { url: string; error: string }[];
}

/**
 * Indexer definitions and their sources (TODO 202/177). Mediarr bundles none (ADR 0002): the
 * operator fetches from a URL of their choosing (one YAML file or a JSON list of YAML URLs),
 * re-fetches every recorded source, or removes an unused definition. Loads when opened.
 */
export function IndexerDefinitionsPanel({
  effectsDisabled,
  disabledReason,
}: {
  effectsDisabled: boolean;
  disabledReason: string;
}) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [report, setReport] = useState<SyncReport | null>(null);
  const definitions = useQuery({
    queryKey: ["indexer-definitions"],
    queryFn: () => api<DefinitionRow[]>("/indexers/definitions"),
    enabled: open,
  });
  const done = (value: SyncReport) => {
    setReport(value);
    void qc.invalidateQueries({ queryKey: ["indexer-definitions"] });
  };
  const fetchUrl = useMutation({
    mutationFn: () =>
      api<SyncReport>("/indexers/definitions/fetch", {
        method: "POST",
        body: JSON.stringify({ url: url.trim() }),
      }),
    onSuccess: done,
  });
  const refresh = useMutation({
    mutationFn: () => api<SyncReport>("/indexers/definitions/refresh", { method: "POST" }),
    onSuccess: done,
  });
  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/indexers/definitions/${encodeURIComponent(id)}`, { method: "DELETE" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["indexer-definitions"] }),
  });
  const busy = effectsDisabled || fetchUrl.isPending || refresh.isPending;
  const error = fetchUrl.error ?? refresh.error ?? remove.error;
  return (
    <details
      className="mt-6 rounded-panel border border-rule p-3 text-sm"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-semibold">{t("indexerDefinitionsPanel.indexerDefinitions")}</summary>
      <div className="mt-2 grid gap-3 text-ui">
        <p className="text-ink-3">{t("indexerDefinitionsPanel.mediarrShipsNoTrackerDefinitions")}</p>
        {effectsDisabled && <p className="text-ink-3">{disabledReason}</p>}
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (url.trim()) fetchUrl.mutate();
          }}
        >
          <label className="grid min-w-0 flex-1 gap-1">
            <span>{t("indexerDefinitionsPanel.definitionSourceUrl")}</span>
            <input
              type="url"
              required
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://example.org/definitions/index.json"
              className="min-w-0 rounded-control border border-rule bg-raised px-2 py-1"
              disabled={busy}
            />
          </label>
          <button type="submit" className="rounded-control border border-rule px-3 py-1" disabled={busy}>
            {fetchUrl.isPending ? t("indexerDefinitionsPanel.fetching") : t("indexerDefinitionsPanel.fetch")}
          </button>
          <button
            type="button"
            className="rounded-control border border-rule px-3 py-1"
            disabled={busy}
            onClick={() => refresh.mutate()}
          >
            {refresh.isPending ? t("indexerDefinitionsPanel.updating") : t("indexerDefinitionsPanel.updateAllSources")}
          </button>
        </form>
        {error && <p role="alert">{error.message}</p>}
        {report && (
          <p role="status">
            {t("indexerDefinitionsPanel.newUpdatedUnchangedInvalidFailed", { length: report.created.length, length2: report.updated.length, length3: report.unchanged.length, length4: report.invalid.length, length5: report.failed.length })}{report.failed.slice(0, 5).map((entry) => (
              <span key={entry.url} className="block break-all text-ink-3">
                {entry.url}: {entry.error}
              </span>
            ))}
          </p>
        )}
        {definitions.isPending && open && <p role="status">{t("indexerDefinitionsPanel.loading")}</p>}
        {definitions.error && (
          <p role="alert">{t("indexerDefinitionsPanel.couldNotLoadDefinitions", { message: definitions.error.message })}</p>
        )}
        {definitions.data && definitions.data.length === 0 && (
          <p className="text-ink-3">{t("indexerDefinitionsPanel.noDefinitionsImported")}</p>
        )}
        {definitions.data && definitions.data.length > 0 && (
          <ul className="grid gap-1" aria-label={t("indexerDefinitionsPanel.importedDefinitions")}>
            {definitions.data.map((row) => (
              <li key={row.id} className="grid gap-0.5 rounded-control border border-rule p-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{row.name}</span>
                  <span className="font-mono text-meta text-ink-3">{row.id}</span>
                  <span className={row.valid ? "text-success" : "text-danger"}>
                    {row.valid ? t("indexerDefinitionsPanel.valid") : t("indexerDefinitionsPanel.invalid")}
                  </span>
                  {row.inUse && <span className="text-ink-3">{t("indexerDefinitionsPanel.inUse")}</span>}
                  <button
                    type="button"
                    className="ml-auto rounded-control border border-rule px-2 py-0.5"
                    disabled={effectsDisabled || row.inUse || remove.isPending}
                    title={row.inUse ? t("indexerDefinitionsPanel.anIndexerStillUsesThis") : undefined}
                    onClick={async () => {
                      if (
                        (await confirmDestructive(
                          t("indexerDefinitionsPanel.removeIndexerDefinitionIndexersCan", { name: row.name, id: row.id })
                        ))
                      )
                        remove.mutate(row.id);
                    }}
                  >{t("indexerDefinitionsPanel.remove")}</button>
                </div>
                <span className="break-all text-meta text-ink-3">
                  {t("indexerDefinitionsPanel.sha256", { sourceUrl: row.sourceUrl ?? t("residual.authored_locally_e8e14f"), slice: row.sha256.slice(0, 12) })}
                </span>
                {!row.valid && row.errors.length > 0 && (
                  <span className="text-meta text-danger">
                    {row.errors.slice(0, 3).join("; ")}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}
