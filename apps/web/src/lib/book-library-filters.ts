/** OM027/OM032 — book library work lists: missing desired formats and edition languages. */
export interface BookWorkLike {
  formats: readonly { state: "wanted" | "fulfilled"; monitored: boolean }[];
  languages?: readonly string[] | undefined;
}

/** A work that already has one format but still wants another, such as EPUB without audiobook. */
export function missesDesiredFormat(work: BookWorkLike): boolean {
  return (
    work.formats.some((target) => target.state === "fulfilled") &&
    work.formats.some((target) => target.state === "wanted" && target.monitored)
  );
}

/** "NL · EN" for a card or row; empty when no edition states a language. */
export function workLanguageLabel(work: BookWorkLike): string {
  return (work.languages ?? []).map((code) => code.toUpperCase()).join(" · ");
}

/** Every language that occurs in the library, for the filter. */
export function libraryLanguages(works: readonly BookWorkLike[]): string[] {
  return [...new Set(works.flatMap((work) => work.languages ?? []))].sort();
}

export function matchesLanguage(work: BookWorkLike, language: string): boolean {
  return language === "all" || (work.languages ?? []).includes(language);
}
