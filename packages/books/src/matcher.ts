import path from "node:path";
import type { BookTruth } from "./identify.js";

/**
 * Book identification from evidence (§33).
 *
 * The EPUB's own metadata is the strongest evidence available and is preferred whenever present —
 * a filename is a guess, an OPF is a statement. The filename parser exists for the formats that
 * carry no readable metadata (PDF/MOBI) and for files whose metadata is missing.
 */

export interface BookCandidate {
  author: string | null;
  title: string;
  series: string | null;
  seriesPosition: number | null;
  year: number | null;
  language: string | null;
  isbn: string | null;
  format: BookTruth["format"];
  /** 0..1 — how much of this came from the file itself rather than its name */
  confidence: number;
  evidence: { signal: string; detail: string }[];
}

/** Strip the noise that ebook release names accumulate. */
function clean(raw: string): string {
  const words = /\s/u.test(raw) ? raw : raw.replace(/[._]+/g, " ");
  return words
    .replace(/\s*[[(](?:retail|epub|mobi|azw3|pdf|v\d+(?:\.\d+)?|\d{4})[)\]]\s*/gi, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * Parse the conventional ebook filename shapes:
 *   "Author - Title"
 *   "Author - Series 03 - Title"
 *   "Title - Author"  (only when a following segment looks like a person)
 */
export function parseBookFilename(fileName: string): {
  author: string | null;
  title: string;
  series: string | null;
  seriesPosition: number | null;
  year: number | null;
} {
  const ext = path.extname(fileName);
  const raw = path.basename(fileName, ext);
  // Read the year from the RAW stem: `clean()` strips "(2015)" as release noise, so looking for it
  // afterwards would always come up empty.
  const yearMatch = raw.match(/\((\d{4})\)/);
  const year = yearMatch ? Number(yearMatch[1]) : null;
  const withoutYear = clean(clean(raw).replace(/\((\d{4})\)/, ""));

  const parts = withoutYear.split(/\s+-\s+/).map((p) => p.trim()).filter(Boolean);

  if (parts.length >= 3) {
    // Author - Series NN - Title
    const seriesPart = parts[1]!;
    const m = seriesPart.match(/^(.*?)[\s#]*(\d+(?:\.\d+)?)$/);
    return {
      author: parts[0]!,
      series: m ? clean(m[1]!) || null : seriesPart,
      seriesPosition: m ? Number(m[2]) : null,
      title: parts.slice(2).join(" - "),
      year,
    };
  }
  if (parts.length === 2) {
    return { author: parts[0]!, title: parts[1]!, series: null, seriesPosition: null, year };
  }
  return { author: null, title: withoutYear || raw, series: null, seriesPosition: null, year };
}

/**
 * Combine file truth with the filename. Metadata read from the file outranks the name; the name only
 * fills gaps. Confidence reflects WHERE the answer came from, so a caller can require file-backed
 * evidence before doing anything irreversible.
 */
export function matchBook(truth: BookTruth): BookCandidate | null {
  if (truth.format === "unknown") return null;

  const parsed = parseBookFilename(path.basename(truth.path));
  const evidence: { signal: string; detail: string }[] = [];
  evidence.push({ signal: "format", detail: `container is ${truth.format} (from magic bytes)` });

  const title = truth.title ?? parsed.title;
  if (truth.title) evidence.push({ signal: "embedded-title", detail: truth.title });
  else evidence.push({ signal: "filename-title", detail: parsed.title });

  const author = truth.authors[0] ?? parsed.author;
  if (truth.authors[0]) evidence.push({ signal: "embedded-author", detail: truth.authors[0] });
  else if (parsed.author) evidence.push({ signal: "filename-author", detail: parsed.author });

  const series = truth.series ?? parsed.series;
  if (truth.series) evidence.push({ signal: "embedded-series", detail: truth.series });

  if (truth.isbn) evidence.push({ signal: "isbn", detail: truth.isbn });

  // Confidence is earned by file-backed evidence, not by a filename that happens to parse.
  let confidence = 0.3;
  if (truth.title) confidence += 0.25;
  if (truth.authors.length > 0) confidence += 0.2;
  if (truth.isbn) confidence += 0.15;
  if (truth.series) confidence += 0.05;
  if (!truth.title && parsed.author) confidence += 0.1; // a well-formed name is weak evidence
  if (truth.extensionMismatch) {
    confidence -= 0.2;
    evidence.push({ signal: "extension-mismatch", detail: truth.warning ?? "content ≠ extension" });
  }

  return {
    author: author ?? null,
    title,
    series: series ?? null,
    seriesPosition: truth.seriesPosition ?? parsed.seriesPosition,
    year: truth.publishedYear ?? parsed.year,
    language: truth.language,
    isbn: truth.isbn,
    format: truth.format,
    confidence: Math.max(0, Math.min(1, Number(confidence.toFixed(2)))),
    evidence,
  };
}
