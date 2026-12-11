import { useId, useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { canSearchTranscripts, formatMoment, readTranscriptSearch } from "../lib/transcript-search.js";
import { t } from "../i18n/messages.js";
import { Button, FormField, SectionLabel, TextInput } from "./ui/index.js";

/**
 * FE110 beside the transcription settings: search the podcast transcripts Mediarr already stored
 * for a word and see which episode says it at what moment. Playing stays with the player.
 */
export function TranscriptSearch() {
  const inputId = useId();
  const [draft, setDraft] = useState("");
  const [query, setQuery] = useState<string | null>(null);
  const search = useQuery({
    queryKey: ["transcript-search", query],
    queryFn: async ({ signal }) =>
      readTranscriptSearch(await api<unknown>(`/integrations/transcription/search?q=${encodeURIComponent(query ?? "")}`, { signal })),
    enabled: query !== null,
    retry: false,
  });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (canSearchTranscripts(draft)) setQuery(draft.trim());
  };
  const data = search.data;
  return (
    <section aria-labelledby="transcript-search-title" className="mt-6">
      <div id="transcript-search-title">
        <SectionLabel>{t("transcriptSearch.title")}</SectionLabel>
      </div>
      <p className="text-ui text-ink-3">{t("transcriptSearch.intro")}</p>
      <form onSubmit={submit} className="mt-2 flex flex-wrap items-end gap-2">
        <FormField label={t("transcriptSearch.label")} htmlFor={inputId}>
          <TextInput id={inputId} value={draft} maxLength={100} onChange={(event) => setDraft(event.target.value)} className="min-w-60" />
        </FormField>
        <Button type="submit" disabled={!canSearchTranscripts(draft) || search.isFetching}>
          {search.isFetching ? t("transcriptSearch.searching") : t("transcriptSearch.search")}
        </Button>
      </form>
      {search.isError && (
        <p role="alert" className="mt-2 text-meta text-danger">
          {search.error instanceof Error ? search.error.message : t("transcriptSearch.failed")}
        </p>
      )}
      {data && (
        <div className="mt-3 grid gap-2" role="status">
          <p className="text-meta text-ink-2">
            {data.hits.length === 0
              ? t("transcriptSearch.none", { query: data.query })
              : t("transcriptSearch.found", { count: data.hits.length, query: data.query })}
          </p>
          {data.hits.length > 0 && (
            <ul className="grid gap-2" aria-label={t("transcriptSearch.resultsLabel")}>
              {data.hits.map((hit) => (
                <li key={hit.episodeId} className="grid gap-1 rounded-control border border-rule px-3 py-2">
                  <div className="flex flex-wrap items-baseline gap-2">
                    <Link to="/podcasts/$id" params={{ id: hit.showId }} className="font-medium text-ink hover:underline">
                      {hit.showTitle}
                    </Link>
                    <span className="text-ui text-ink-2">{hit.episodeTitle}</span>
                    {hit.stale && <span className="text-meta text-warning">{t("transcriptSearch.stale")}</span>}
                  </div>
                  <ul className="grid gap-0.5">
                    {hit.matches.map((match, index) => (
                      <li key={index} className="text-meta text-ink-2">
                        <span className="font-medium tabular-nums text-ink">{formatMoment(match.startSeconds)}</span> {match.text}
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
