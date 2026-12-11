import { t } from "../i18n/messages.js";

export interface BookEditionLabelSource {
  id: string;
  editionName: string | null;
  isbn: string | null;
  language: string | null;
  kind: string;
}

export interface BookFormatIntentTarget {
  id: string;
  format: string;
  editionId: string | null;
}

export type BookFormatSearchIntent =
  | { allowed: true; editionId: string | null; resourceRef: string; targetId?: string }
  | { allowed: false; reason: "edition-unavailable" | "ambiguous-target" | "target-unavailable" };

const KIND_LABELS: Record<string, () => string> = {
  ebook: () => t("books.formatBinding.ebook"),
  audiobook: () => t("books.formatBinding.audiobook"),
  "print-ref": () => t("books.formatBinding.printReference"),
};

function displayKind(kind: string): string | null {
  const normalized = kind.trim();
  if (!normalized) return null;
  const known = KIND_LABELS[normalized.toLowerCase()];
  return (
    known?.() ??
    normalized.replace(/[-_]+/g, " ").replace(/\b[a-z]/g, (character) => character.toUpperCase())
  );
}

function displayLanguage(language: string | null): string | null {
  const value = language?.trim();
  if (!value) return null;
  if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(value)) return value;
  try {
    const locale = Intl.getCanonicalLocales(value)[0];
    return locale
      ? (new Intl.DisplayNames(["en"], { type: "language" }).of(locale) ?? value)
      : value;
  } catch {
    return value;
  }
}

function displayIsbn(isbn: string): string {
  return t("books.formatBinding.isbn", { isbn });
}

/** Resolve a format target only against editions in the current Work detail response. */
export function bookFormatBindingLabel(
  editionId: string | null,
  editions: readonly BookEditionLabelSource[]
): string {
  if (editionId === null) return t("books.formatBinding.anyEdition");
  const index = editions.findIndex((edition) => edition.id === editionId);
  if (index < 0) return t("books.formatBinding.unavailable");

  const edition = editions[index]!;
  const name = edition.editionName?.trim() || null;
  const isbn = edition.isbn?.trim() || null;
  const identity = name
    ? name
    : isbn
      ? displayIsbn(isbn)
      : t("books.formatBinding.edition", { number: index + 1 });
  const details = [displayKind(edition.kind), displayLanguage(edition.language)];
  if (name && isbn) details.push(displayIsbn(isbn));
  return [identity, ...details.filter((detail): detail is string => Boolean(detail))].join(" · ");
}

/** Build search references only from a current Work's persisted target and editions. */
export function deriveBookFormatSearchIntent(
  workId: string,
  format: string,
  targets: readonly BookFormatIntentTarget[],
  editions: readonly Pick<BookEditionLabelSource, "id">[]
): BookFormatSearchIntent {
  const matchingTargets = targets.filter((target) => target.format === format);
  if (matchingTargets.length > 1) return { allowed: false, reason: "ambiguous-target" };
  const target = matchingTargets[0];
  if (target && (typeof target.id !== "string" || !target.id.trim())) {
    return { allowed: false, reason: "target-unavailable" };
  }
  const editionId = target?.editionId ?? null;
  if (editionId === null) {
    return {
      allowed: true,
      editionId: null,
      resourceRef: `book-work:${workId}`,
      ...(target ? { targetId: target.id } : {}),
    };
  }
  if (!editions.some((edition) => edition.id === editionId)) {
    return { allowed: false, reason: "edition-unavailable" };
  }
  return {
    allowed: true,
    editionId,
    resourceRef: `book-edition:${editionId}`,
    ...(target ? { targetId: target.id } : {}),
  };
}
