import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import {
  EMPTY_CATALOG_FILTER,
  catalogLanguages,
  filterIndexerCatalog,
  presetFromCatalog,
  type IndexerCatalogEntry,
  type IndexerCatalogFilter,
  type IndexerPreset,
} from "../lib/indexer-catalog.js";
import { Button, FormField, SelectInput, StateChip, TextInput } from "./ui/index.js";

const SHOWN = 40;

/**
 * ST044 — add an indexer from a searchable catalogue of the definitions already imported into
 * this instance. Choosing one only fills in the add form; nothing is saved until the operator
 * reviews and confirms the form. Loads when opened, so the page itself fires no extra request.
 */
export function IndexerCatalogPicker({ onPick }: { onPick: (preset: IndexerPreset) => void }) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<IndexerCatalogFilter>(EMPTY_CATALOG_FILTER);
  const [picked, setPicked] = useState<string | null>(null);
  const catalog = useQuery({
    queryKey: ["indexer-definitions", "catalog"],
    queryFn: () => api<{ entries: IndexerCatalogEntry[] }>("/indexers/definitions/catalog"),
    enabled: open,
  });
  const entries = catalog.data?.entries ?? [];
  const matches = useMemo(() => filterIndexerCatalog(entries, filter), [entries, filter]);
  const set = <K extends keyof IndexerCatalogFilter>(key: K, value: IndexerCatalogFilter[K]) =>
    setFilter((current) => ({ ...current, [key]: value }));
  const privacyLabel = (privacy: IndexerCatalogEntry["privacy"]) => t(`indexerCatalog.privacy.${privacy}`);
  const protocolLabel = (protocol: IndexerCatalogEntry["protocol"]) =>
    protocol ? t(`indexerCatalog.protocol.${protocol}`) : t("indexerCatalog.protocol.unknown");

  return (
    <details className="mb-4 rounded-panel border border-rule p-3" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-ui font-semibold">{t("indexerCatalog.title")}</summary>
      <div className="mt-2 grid gap-3 text-ui">
        <p className="text-meta text-ink-3">{t("indexerCatalog.intro")}</p>
        {catalog.isPending && open ? (
          <p role="status" className="text-ink-3">{t("common.loading")}</p>
        ) : catalog.isError ? (
          <p role="alert" className="text-danger">{catalog.error instanceof Error ? catalog.error.message : t("indexerCatalog.loadFailed")}</p>
        ) : entries.length === 0 ? (
          <p className="text-ink-3">{t("indexerCatalog.empty")}</p>
        ) : (
          <>
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              <FormField label={t("indexerCatalog.search")} htmlFor="indexer-catalog-query">
                <TextInput id="indexer-catalog-query" type="search" value={filter.query} onChange={(event) => set("query", event.target.value)} />
              </FormField>
              <FormField label={t("indexerCatalog.privacy")} htmlFor="indexer-catalog-privacy">
                <SelectInput id="indexer-catalog-privacy" value={filter.privacy} onChange={(event) => set("privacy", event.target.value as IndexerCatalogFilter["privacy"])}>
                  <option value="all">{t("indexerCatalog.all")}</option>
                  <option value="public">{privacyLabel("public")}</option>
                  <option value="semi-private">{privacyLabel("semi-private")}</option>
                  <option value="private">{privacyLabel("private")}</option>
                </SelectInput>
              </FormField>
              <FormField label={t("indexerCatalog.protocol")} htmlFor="indexer-catalog-protocol">
                <SelectInput id="indexer-catalog-protocol" value={filter.protocol} onChange={(event) => set("protocol", event.target.value as IndexerCatalogFilter["protocol"])}>
                  <option value="all">{t("indexerCatalog.all")}</option>
                  <option value="torrent">{protocolLabel("torrent")}</option>
                  <option value="usenet">{protocolLabel("usenet")}</option>
                  <option value="unknown">{protocolLabel(null)}</option>
                </SelectInput>
              </FormField>
              <FormField label={t("indexerCatalog.language")} htmlFor="indexer-catalog-language">
                <SelectInput id="indexer-catalog-language" value={filter.language} onChange={(event) => set("language", event.target.value)}>
                  <option value="all">{t("indexerCatalog.all")}</option>
                  {catalogLanguages(entries).map((language) => (
                    <option key={language} value={language}>{language}</option>
                  ))}
                </SelectInput>
              </FormField>
            </div>
            <p role="status" className="text-meta text-ink-3">{t("indexerCatalog.count", { shown: Math.min(matches.length, SHOWN), total: matches.length })}</p>
            {matches.length === 0 ? (
              <p className="text-ink-3">{t("indexerCatalog.noMatch")}</p>
            ) : (
              <ul className="grid gap-2" aria-label={t("indexerCatalog.results")}>
                {matches.slice(0, SHOWN).map((entry) => (
                  <li key={entry.id} className="flex flex-wrap items-start justify-between gap-2 rounded-control border border-rule px-3 py-2">
                    <div className="min-w-0">
                      <p className="font-medium text-ink">{entry.name}</p>
                      <p className="mt-1 flex flex-wrap gap-1.5 text-meta">
                        <StateChip tone={entry.privacy === "public" ? "neutral" : "info"}>{privacyLabel(entry.privacy)}</StateChip>
                        <StateChip tone={entry.protocol ? "neutral" : "warning"}>{protocolLabel(entry.protocol)}</StateChip>
                        <StateChip tone="neutral">{entry.language}</StateChip>
                        {entry.needsLogin && <StateChip tone="neutral">{t("indexerCatalog.needsLogin")}</StateChip>}
                        {entry.inUse && <StateChip tone="success">{t("indexerCatalog.inUse")}</StateChip>}
                      </p>
                      {entry.description && <p className="mt-1 text-meta text-ink-3">{entry.description}</p>}
                    </div>
                    <Button
                      onClick={() => {
                        setPicked(entry.name);
                        onPick(presetFromCatalog(entry));
                      }}
                      aria-label={t("indexerCatalog.useNamed", { name: entry.name })}
                    >
                      {t("indexerCatalog.use")}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {picked && <p role="status" className="text-meta text-success">{t("indexerCatalog.picked", { name: picked })}</p>}
          </>
        )}
      </div>
    </details>
  );
}
