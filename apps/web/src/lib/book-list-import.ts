/**
 * OM039: read a Goodreads or Hardcover CSV export and match each row against the works already in
 * the library. Matching is deliberately literal: an exact normalised title and author is "found",
 * an exact title with another or missing author is "doubt", everything else "not found". Nothing
 * is looked up at a provider and nothing is guessed.
 */
export const CSV_MAX_BYTES = 5 * 1024 * 1024;
export const CSV_MAX_ROWS = 5000;

/** RFC 4180 CSV: quoted fields, doubled quotes, CRLF or LF line ends. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += char;
      continue;
    }
    if (char === '"' && field === "") quoted = true;
    else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      if (row.some((cell) => cell.trim() !== "")) rows.push(row);
      row = [];
      field = "";
      if (rows.length > CSV_MAX_ROWS) break;
    } else field += char;
  }
  row.push(field);
  if (row.some((cell) => cell.trim() !== "")) rows.push(row);
  return rows;
}

export interface ReadingListEntry {
  title: string;
  author: string | null;
  shelf: string | null;
}

export type ReadingListParse =
  | { ok: true; source: "goodreads" | "hardcover" | "csv"; entries: ReadingListEntry[] }
  | { ok: false; reason: "noTitleColumn" | "empty" | "tooLarge" };

const header = (cells: string[], ...names: string[]) =>
  cells.findIndex((cell) => names.includes(cell.trim().toLowerCase()));

export function parseReadingList(text: string): ReadingListParse {
  if (text.length > CSV_MAX_BYTES) return { ok: false, reason: "tooLarge" };
  const rows = parseCsv(text.replace(/^﻿/, ""));
  if (rows.length < 2) return { ok: false, reason: "empty" };
  const head = rows[0]!;
  const title = header(head, "title");
  if (title < 0) return { ok: false, reason: "noTitleColumn" };
  const author = header(head, "author", "authors", "author(s)", "author l-f");
  const shelf = header(head, "exclusive shelf", "status", "shelf", "read status");
  const source = head.some((cell) => cell.trim().toLowerCase() === "exclusive shelf")
    ? "goodreads"
    : head.some((cell) => /hardcover/i.test(cell)) || header(head, "read status") >= 0
      ? "hardcover"
      : "csv";
  const entries = rows
    .slice(1, CSV_MAX_ROWS + 1)
    .map((cells) => ({
      title: (cells[title] ?? "").trim(),
      author: author >= 0 ? (cells[author] ?? "").trim() || null : null,
      shelf: shelf >= 0 ? (cells[shelf] ?? "").trim() || null : null,
    }))
    .filter((entry) => entry.title !== "");
  if (entries.length === 0) return { ok: false, reason: "empty" };
  return { ok: true, source, entries };
}

/** Lower-case, accents and punctuation removed, a series suffix "(Series, #2)" and subtitle dropped. */
export function normalizeTitle(title: string): string {
  return title
    .replace(/\s*\([^)]*#\s*\d+[^)]*\)\s*$/, "")
    .split(/[:]/)[0]!
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/^(the|a|an|de|het|een)\s+/, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function normalizeAuthor(author: string): string {
  // "Last, First" (Goodreads "Author l-f") becomes "first last".
  const flipped = /^[^,]+,\s*[^,]+$/.test(author) ? author.split(",").reverse().join(" ") : author;
  return flipped
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export interface LibraryWorkRef {
  workId: string;
  title: string;
  authorName: string;
  monitored: boolean;
}

export type MatchResult =
  | { state: "found"; work: LibraryWorkRef }
  | { state: "doubt"; candidates: LibraryWorkRef[] }
  | { state: "notFound" };

export function matchReadingList(entries: readonly ReadingListEntry[], works: readonly LibraryWorkRef[]) {
  const byTitle = new Map<string, LibraryWorkRef[]>();
  for (const work of works) {
    const key = normalizeTitle(work.title);
    byTitle.set(key, [...(byTitle.get(key) ?? []), work]);
  }
  return entries.map((entry) => {
    const candidates = byTitle.get(normalizeTitle(entry.title)) ?? [];
    let result: MatchResult;
    if (candidates.length === 0) result = { state: "notFound" };
    else {
      const author = entry.author ? normalizeAuthor(entry.author) : null;
      const exact = author ? candidates.filter((work) => normalizeAuthor(work.authorName) === author) : [];
      result = exact.length === 1 ? { state: "found", work: exact[0]! } : { state: "doubt", candidates };
    }
    return { entry, result };
  });
}
