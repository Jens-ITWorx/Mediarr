import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { ListSearch } from "../lib/library-list-search.js";
import { parseNaturalLibraryQuery, SUBTITLE_LANGUAGES, type NaturalQueryResult, type UnderstoodPart } from "../lib/library-natural-query.js";
import { t } from "../i18n/messages.js";
import { Button, SelectInput, TextInput } from "./ui/index.js";

function describe(part: UnderstoodPart): string {
  switch (part.kind) {
    case "domain": return t(part.value === "movie" ? "naturalQuery.part.movies" : "naturalQuery.part.series");
    case "year": return t("naturalQuery.part.year", { year: part.value });
    case "decade": return t("naturalQuery.part.decade", { from: part.value, to: part.value + 9 });
    case "quality":
    case "state": return t(`library.filter.${part.value}`);
    case "subtitle": {
      const language = t(`naturalQuery.language.${part.value.replace(/^-/, "") as (typeof SUBTITLE_LANGUAGES)[number]}`);
      const text = t(part.value.startsWith("-") ? "naturalQuery.part.withoutSubtitles" : "naturalQuery.part.withSubtitles", { language });
      return part.assumedLanguage ? `${text} ${t("naturalQuery.assumedDutch")}` : text;
    }
    case "genre": return t("naturalQuery.part.genre", { genre: part.value });
  }
}

/**
 * FE115: type what you want to see ("films uit 2024 in 4K zonder Nederlandse ondertitels") and the
 * library filters are set. A local parser, no external service; it only changes the view.
 */
export function NaturalLibraryQuery({ path, genres, search, onChange }: {
  path: "/movies" | "/series";
  /** The genre values to recognise; read on demand, since the genre options may not be loaded yet. */
  genres: () => Promise<readonly string[]>;
  search: ListSearch;
  onChange: (patch: Partial<ListSearch>) => void;
}) {
  const navigate = useNavigate();
  const [text, setText] = useState("");
  const [result, setResult] = useState<NaturalQueryResult | null>(null);
  const apply = async () => {
    const parsed = parseNaturalLibraryQuery(text, await genres());
    setResult(parsed);
    if (!parsed.understood.length) return;
    const patch: Partial<ListSearch> = {
      genre: parsed.search.genre, decade: parsed.search.decade, year: parsed.search.year, subtitle: parsed.search.subtitle,
      filter: parsed.search.filter ?? "all", jumpLetter: undefined, jumpDecade: undefined,
    };
    const target = parsed.domain === "series" ? "/series" : parsed.domain === "movie" ? "/movies" : path;
    if (target === path) onChange(patch);
    else void navigate({ to: target, search: { ...patch, ...(patch.filter === "all" ? { filter: undefined } : {}) } as ListSearch });
  };
  const subtitleValue = search.subtitle ?? "";
  return (
    // Folded like the other filter families, so on a phone the grid is not pushed below the fold.
    <details className="min-w-0 border-b border-rule py-1 text-meta" open={!!search.subtitle}>
      <summary className="min-h-11 cursor-pointer content-center font-semibold text-ink-2"><span className="ml-1">{t("naturalQuery.label")}</span></summary>
      <div className="pb-2 pl-3">
      <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => { event.preventDefault(); void apply(); }}>
        <label className="min-w-0 flex-1 text-ink-2">
          {t("naturalQuery.label")}
          <TextInput className="mt-1 w-full" type="search" maxLength={300} value={text} placeholder={t("naturalQuery.placeholder")} onChange={(event) => setText(event.target.value)} />
        </label>
        <Button type="submit" variant="secondary" disabled={!text.trim()}>{t("naturalQuery.apply")}</Button>
      </form>
      <p className="mt-1 text-ink-3">{t("naturalQuery.explain")}</p>
      {result && (
        <div role="status" className="mt-1 text-ink-2">
          {result.understood.length ? <p>{t("naturalQuery.understood", { parts: result.understood.map(describe).join(" · ") })}</p> : <p>{t("naturalQuery.nothing")}</p>}
          {result.conflicts.length > 0 && <p>{t("naturalQuery.conflicts", { parts: result.conflicts.map((value) => t(`library.filter.${value}`)).join(", ") })}</p>}
          {result.ignored.length > 0 && <p>{t("naturalQuery.ignored", { words: result.ignored.join(", ") })}</p>}
        </div>
      )}
      <label className="mt-2 block text-ink-2">
        {t("naturalQuery.subtitleFilter")}
        <SelectInput className="mt-1 w-full max-w-xl" value={subtitleValue} onChange={(event) => onChange({ subtitle: event.target.value || undefined })}>
          <option value="">{t("videoLibrary.all")}</option>
          {SUBTITLE_LANGUAGES.flatMap((language) => [
            <option key={language} value={language}>{t("naturalQuery.part.withSubtitles", { language: t(`naturalQuery.language.${language}`) })}</option>,
            <option key={`-${language}`} value={`-${language}`}>{t("naturalQuery.part.withoutSubtitles", { language: t(`naturalQuery.language.${language}`) })}</option>,
          ])}
        </SelectInput>
      </label>
      <p className="mt-1 text-ink-3">{t("naturalQuery.subtitleSource")}</p>
      </div>
    </details>
  );
}
