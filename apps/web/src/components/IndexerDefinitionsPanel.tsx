import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { confirmDestructive } from "./ConfirmHost.js";
import { Button, SelectInput, TextInput } from "./ui/index.js";
import { Tooltip } from "./ui/Tooltip.js";

interface DefinitionRow {
  id: string;
  name: string;
  sourceUrl: string | null;
  sha256: string;
  importedAt: string;
  valid: boolean;
  /** compatibility with the current runtime: ready, unsupported (features named) or invalid */
  status?: "ready" | "unsupported" | "invalid";
  unsupported?: string[];
  errors: string[];
  inUse: boolean;
}
interface DefinitionTestReport {
  status: "ready" | "unsupported" | "invalid";
  ran: boolean;
  skipped: { reason: string; retryAt: string | null } | null;
  login: { required: boolean; ok: boolean | null; message: string | null } | null;
  requests: { purpose: string; method: string; path: string; ok: boolean; statusCode: number | null; error: string | null }[];
  rows: number;
  releases: number;
  titles: string[];
  emptySelectors: string[];
  error: string | null;
  durationMs: number;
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
                    {statusLabel(row)}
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
                {row.status === "unsupported" && (row.unsupported ?? []).length > 0 ? (
                  <span className="text-meta text-danger">
                    {t("indexerDefinitionsPanel.unsupportedFeatures", { features: (row.unsupported ?? []).slice(0, 5).join("; ") })}
                  </span>
                ) : (
                  !row.valid && row.errors.length > 0 && (
                    <span className="text-meta text-danger">
                      {row.errors.slice(0, 3).join("; ")}
                    </span>
                  )
                )}
                {row.valid && (
                  <DefinitionTest definitionId={row.id} effectsDisabled={effectsDisabled} disabledReason={disabledReason} />
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}

function statusLabel(row: DefinitionRow): string {
  const status = row.status ?? (row.valid ? "ready" : "invalid");
  if (status === "ready") return t("indexerDefinitionsPanel.statusReady");
  if (status === "unsupported") return t("indexerDefinitionsPanel.statusUnsupported");
  return t("indexerDefinitionsPanel.invalid");
}

/**
 * "Test this definition": one real search against the operator's own site — an indexer that uses
 * this definition (its proxy, budget and timeout apply) or a URL. Refused under Observe.
 */
function DefinitionTest({
  definitionId,
  effectsDisabled,
  disabledReason,
}: {
  definitionId: string;
  effectsDisabled: boolean;
  disabledReason: string;
}) {
  const [open, setOpen] = useState(false);
  const [indexerId, setIndexerId] = useState("");
  const [url, setUrl] = useState("");
  const [query, setQuery] = useState("");
  const indexers = useQuery({
    queryKey: ["indexers", "definition-test"],
    queryFn: () => api<{ indexers: { id: string; name: string; definitionId: string | null }[] }>("/indexers"),
    enabled: open,
  });
  const using = (indexers.data?.indexers ?? []).filter((indexer) => indexer.definitionId === definitionId);
  const run = useMutation({
    mutationFn: () =>
      api<DefinitionTestReport>(`/indexers/definitions/${encodeURIComponent(definitionId)}/test`, {
        method: "POST",
        body: JSON.stringify({
          ...(indexerId ? { indexerId } : { url: url.trim() }),
          ...(query.trim() ? { q: query.trim() } : {}),
        }),
      }),
  });
  if (!open) {
    return (
      <Tooltip content={effectsDisabled ? disabledReason : undefined}><span className="inline-flex" tabIndex={effectsDisabled ? 0 : undefined}><Button
        className="justify-self-start"
        disabled={effectsDisabled}
        onClick={() => setOpen(true)}
      >{t("indexerDefinitionsPanel.testDefinition")}</Button></span></Tooltip>
    );
  }
  const report = run.data;
  return (
    <div className="mt-1 grid gap-2 rounded-control border border-rule p-2">
      <p className="text-meta text-ink-3">{t("indexerDefinitionsPanel.testExplain")}</p>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (indexerId || url.trim()) run.mutate();
        }}
      >
        {using.length > 0 && (
          <label className="grid gap-1">
            <span>{t("indexerDefinitionsPanel.testIndexer")}</span>
            <SelectInput
              value={indexerId}
              onChange={(event) => setIndexerId(event.target.value)}
            >
              <option value="">{t("indexerDefinitionsPanel.testUseUrl")}</option>
              {using.map((indexer) => (
                <option key={indexer.id} value={indexer.id}>{indexer.name}</option>
              ))}
            </SelectInput>
          </label>
        )}
        {!indexerId && (
          <label className="grid min-w-0 flex-1 gap-1">
            <span>{t("indexerDefinitionsPanel.testUrl")}</span>
            <TextInput
              type="url"
              required
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://tracker.example/"
              className="min-w-0"
            />
          </label>
        )}
        <label className="grid gap-1">
          <span>{t("indexerDefinitionsPanel.testQuery")}</span>
          <TextInput
            type="search"
            value={query}
            maxLength={200}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <Button type="submit" variant="primary" disabled={effectsDisabled || run.isPending}>
          {run.isPending ? t("indexerDefinitionsPanel.testRunning") : t("indexerDefinitionsPanel.testRun")}
        </Button>
        <Button onClick={() => setOpen(false)}>
          {t("indexerDefinitionsPanel.testClose")}
        </Button>
      </form>
      {run.error && <p role="alert">{run.error.message}</p>}
      {report && (
        <div role="status" className="grid gap-1 text-meta">
          {!report.ran && report.skipped && (
            <span>{t("indexerDefinitionsPanel.testSkipped", { reason: report.skipped.reason })}</span>
          )}
          {!report.ran && !report.skipped && <span>{t("indexerDefinitionsPanel.testNotRun")}</span>}
          {report.ran && report.login?.required && (
            <span className={report.login.ok ? "text-success" : "text-danger"}>
              {report.login.ok
                ? t("indexerDefinitionsPanel.testLoginOk")
                : t("indexerDefinitionsPanel.testLoginFailed", { message: report.login.message ?? "" })}
            </span>
          )}
          {report.requests.map((request, index) => (
            <span key={index} className={request.ok ? "text-success" : "text-danger"}>
              {t(request.ok ? "indexerDefinitionsPanel.testRequestOk" : "indexerDefinitionsPanel.testRequestFailed", {
                method: request.method,
                path: request.path,
                status: request.statusCode ?? "—",
              })}
            </span>
          ))}
          {report.ran && (
            <span>{t("indexerDefinitionsPanel.testRows", { rows: report.rows, releases: report.releases, ms: report.durationMs })}</span>
          )}
          {report.titles.length > 0 && (
            <ul className="list-inside list-disc" aria-label={t("indexerDefinitionsPanel.testTitles")}>
              {report.titles.map((title, index) => <li key={index} className="break-all">{title}</li>)}
            </ul>
          )}
          {report.emptySelectors.length > 0 && (
            <span className="text-danger">
              {t("indexerDefinitionsPanel.testEmptySelectors", { selectors: report.emptySelectors.join(", ") })}
            </span>
          )}
          {report.error && <span className="text-danger">{report.error}</span>}
        </div>
      )}
    </div>
  );
}
