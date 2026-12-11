import { readBookEditionFacts } from "../lib/book-edition-facts.js";
import { t } from "../i18n/messages.js";

export function BookTranslationCredits({ value }: { value: unknown }) {
  const facts = readBookEditionFacts(value);
  if (!facts?.originalTitle && !facts?.translators?.length) return null;
  return <div className="mt-1 space-y-1 text-meta text-ink-2">
    {facts.originalTitle && <p>{t("bookEditionCards.originalTitle")}: {facts.originalTitle}</p>}
    {facts.translators?.length ? <p>{t("bookEditionCards.translators")}: {facts.translators.join(", ")}</p> : null}
  </div>;
}
