import { ChoiceInput } from "./ui/index.js";
import { useId } from "react";
import { t } from "../i18n/messages.js";
import { formatNumber } from "../lib/format.js";
import { SearchArtwork } from "./SearchArtwork.js";
import { readBookEditionFacts, readBookEditionFileMatches } from "../lib/book-edition-facts.js";

export interface BookEditionChoice {
  id: string;
  editionName: string | null;
  isbn: string | null;
  language: string | null;
  assets: { format: string }[];
  bibliographicFacts?: unknown;
  matchingFileFormats?: unknown;
}

/** Current target binding uses the existing mutation guard; comparison itself is read only. */
export function BookEditionChooser({ editions, value, label, targetLabel, format, disabled, onChange }: {
  editions: readonly BookEditionChoice[];
  value: string | null;
  label: string;
  targetLabel: string;
  format: string;
  disabled: boolean;
  onChange: (editionId: string | null) => void;
}) {
  const name = useId();
  const matching = editions.filter(candidate => readBookEditionFileMatches(candidate.matchingFileFormats).includes(format));
  return <details className="min-w-44 max-w-full" aria-label={targetLabel}>
    <summary className="min-h-11 cursor-pointer rounded-control border border-rule px-3 py-2 text-meta md:min-h-8">
      {label}
    </summary>
    <fieldset disabled={disabled} className="mt-2 grid gap-2">
      <legend className="mb-2 font-medium">{targetLabel} · {t("bookEditionCards.choose")}</legend>
      <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-panel border border-rule p-3">
        <ChoiceInput type="radio" name={name} checked={value === null} onChange={() => onChange(null)} />
        {t("bookEditionCards.any")}
      </label>
      {value !== null && !editions.some(edition => edition.id === value) ?
        <p role="status" className="text-meta text-warning">{t("bookEditionCards.unavailable")}</p> : null}
      {editions.map((edition, index) => {
        const facts = readBookEditionFacts(edition.bibliographicFacts, edition.id);
        return <label key={edition.id} className="flex min-h-11 cursor-pointer gap-3 rounded-panel border border-rule p-3 has-checked:border-accent has-checked:bg-accent/5">
        <ChoiceInput type="radio" name={name} value={edition.id} checked={value === edition.id} onChange={() => onChange(edition.id)} className="mt-1 shrink-0" />
        <SearchArtwork url={facts?.coverUrl ?? null} />
        <span className="min-w-0 flex-1 break-words">
          <span className="block break-words font-medium">{edition.editionName ?? edition.isbn ?? t("bookEditionCards.edition", { number: index + 1 })}</span>
          {matching.length === 1 && matching[0]?.id === edition.id ? <><span className="block text-meta text-accent">{t("bookEditionCards.fileMatch")}</span><span className="block text-meta text-ink-3">{t("bookEditionCards.fileMatchScope")}</span></> : null}
          <span className="mt-1 block text-meta text-ink-2">{t("bookEditionCards.formats")}: {[...new Set(edition.assets.map(asset => asset.format.toUpperCase()))].join(" / ") || t("status.unknown")}</span>
          <span className="block text-meta text-ink-2">{t("bookEditionCards.language")}: {edition.language ?? t("status.unknown")}</span>
          <span className="block text-meta text-ink-2">ISBN: {edition.isbn ?? t("status.unknown")}</span>
          <span className="block text-meta text-ink-3">{t("bookEditionCards.publisher")}: {facts?.publisher ?? t("status.unknown")} · {t("bookEditionCards.year")}: {facts?.year ?? t("status.unknown")}</span>
          <span className="block text-meta text-ink-3">{t("bookEditionCards.pages")}: {facts?.pageCount !== null && facts?.pageCount !== undefined ? formatNumber(facts.pageCount) : t("status.unknown")}</span>
          {facts?.originalTitle ? <span className="block text-meta text-ink-2">{t("bookEditionCards.originalTitle")}: {facts.originalTitle}</span> : null}
          {facts?.translators?.length ? <span className="block text-meta text-ink-2">{t("bookEditionCards.translators")}: {facts.translators.join(", ")}</span> : null}
        </span>
      </label>; })}
      <p className="text-meta text-ink-3">{t("bookEditionCards.count", { count: formatNumber(editions.length) })}</p>
    </fieldset>
  </details>;
}
