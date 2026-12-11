import { canonicalBookIsbn } from "@mediarr/contracts";
import { MetadataNoMatchError } from "../governance.js";
import type { ProviderFieldValues } from "../orchestrator.js";

function text(value: unknown, max = 500): string | null {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max && !/[\u0000-\u001f\u007f-\u009f]/.test(value) ? value.trim() : null;
}
/** Exact Edition JSON, never work-search medians or the first publisher across many editions.
 * https://openlibrary.org/dev/docs/api/books and https://openlibrary.org/type/edition */
export function openLibraryEditionFields(raw: unknown, requestedIsbn: string): ProviderFieldValues {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new MetadataNoMatchError("openlibrary");
  const doc = raw as Record<string, unknown>, expected = canonicalBookIsbn(requestedIsbn);
  const id = typeof doc.key === "string" && /^\/books\/OL[1-9]\d{0,15}M$/.test(doc.key) ? doc.key.slice(7) : null;
  const isbns = [doc.isbn_10, doc.isbn_13].flatMap(value => Array.isArray(value) && value.length <= 100 ? value : [])
    .flatMap(value => typeof value === "string" ? [canonicalBookIsbn(value)] : []).filter((value): value is string => value !== null);
  if (!expected || !id || !isbns.includes(expected)) throw new MetadataNoMatchError("openlibrary");
  const publishers = Array.isArray(doc.publishers) && doc.publishers.length <= 40 ? doc.publishers.flatMap(value => text(value) ? [text(value)!] : []) : [];
  const cover = Array.isArray(doc.covers) ? doc.covers.slice(0, 40).find(value => Number.isSafeInteger(value) && Number(value) > 0) : null;
  const credits = Array.isArray(doc.contributors) && doc.contributors.length <= 100 ? doc.contributors : null;
  // Only an explicit structured role identifies a translator. Free-text contributions/by_statement do not.
  const translators = credits === null ? null : credits.flatMap(value => {
    if (!value || typeof value !== "object") return [];
    const row = value as Record<string, unknown>, name = text(row.name, 200);
    return typeof row.role === "string" && row.role.trim().toLowerCase() === "translator" && name ? [name] : [];
  });
  return { confidence: 1, fields: { editionBibliography: { version: 1, provider: "openlibrary", providerEditionId: id, isbns: [...new Set(isbns)],
    publisher: publishers.length ? publishers.join(" · ") : null, publishDate: text(doc.publish_date, 100),
    pageCount: Number.isSafeInteger(doc.number_of_pages) && Number(doc.number_of_pages) > 0 && Number(doc.number_of_pages) <= 1_000_000 ? doc.number_of_pages : null,
    cover: cover ? `https://covers.openlibrary.org/b/id/${cover}-L.jpg` : null,
    originalTitle: text(doc.translation_of), translators: translators?.length ? [...new Set(translators)].slice(0, 32) : null } } };
}
