import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { Button, Panel } from "./ui/index.js";

interface SuggestionResponse {
  suggestions: { tmdbCollectionId: string; count: number; movies: { identityId: string; title: string; year: number | null }[] }[];
  total: number;
}

/**
 * AU-J03: collections the library already implies. Each film's TMDB record names its collection;
 * when two or more library films share one that Mediarr does not have yet, it is listed here with a
 * button that opens the reviewed catalogue picker searched for its first film. Nothing is created
 * without that review.
 */
export function CollectionSuggestions({ canCreate, onPick }: { canCreate: boolean; onPick: (query: string) => void }) {
  const suggestions = useQuery({
    queryKey: ["collections", "suggestions"],
    queryFn: ({ signal }) => api<SuggestionResponse>("/collections/suggestions", { signal }),
    staleTime: 60_000,
  });
  const rows = suggestions.data?.suggestions ?? [];
  if (!suggestions.isSuccess || rows.length === 0) return null;
  return (
    <Panel title={t("collectionSuggestions.title", { count: suggestions.data.total })} description={t("collectionSuggestions.description")}>
      <ul className="divide-y divide-rule">
        {rows.map((row) => (
          <li key={row.tmdbCollectionId} className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2">
            <p className="min-w-0 flex-1 break-words text-ui">
              {row.movies.map((movie) => (movie.year ? `${movie.title} (${movie.year})` : movie.title)).join(", ")}
              {row.count > row.movies.length ? ` ${t("collectionSuggestions.more", { count: row.count - row.movies.length })}` : ""}
            </p>
            <Button disabled={!canCreate} onClick={() => onPick(row.movies[0]!.title)}>
              {t("collectionSuggestions.add")}
            </Button>
          </li>
        ))}
      </ul>
    </Panel>
  );
}
