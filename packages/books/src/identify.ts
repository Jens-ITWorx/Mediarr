import fsp from "node:fs/promises";
import path from "node:path";
import { XMLParser } from "fast-xml-parser";
import { EPUB_ENTRY_READ_LIMITS, EpubArchiveSafetyError, openBoundedEpubZip } from "./epub-zip.js";
import { readMobiMetadata } from "./mobi.js";
import { canonicalBookIsbn } from "./isbn.js";

/**
 * Ebook identification — Media Truth for documents (§33).
 *
 * The same principle the rest of Mediarr uses for video applies here: the FILE is the authority, not
 * its name. An `.epub` that is not a ZIP is not an EPUB, and an EPUB carries real metadata (title,
 * author, series, language, ISBN) inside its OPF package document. Reading that beats parsing a
 * filename, and where it disagrees with the filename the file wins.
 *
 * Formats are detected by magic bytes; a claimed extension is only ever a hint.
 */

export type BookFormat = "epub" | "pdf" | "mobi" | "azw3" | "cbz" | "unknown";

export interface BookTruth {
  path: string;
  format: BookFormat;
  sizeBytes: number;
  /** true when the bytes contradict the extension — a strong signal something is wrong */
  extensionMismatch: boolean;
  title: string | null;
  authors: string[];
  language: string | null;
  publisher: string | null;
  publishedYear: number | null;
  isbn: string | null;
  /** An explicitly stated EPUB ISBN was invalid or multiple distinct ISBNs were declared. */
  isbnEvidenceInvalid?: boolean;
  /** Calibre and most tools write series metadata; it drives {Series}/{SeriesPosition} naming */
  series: string | null;
  seriesPosition: number | null;
  /** why identification stopped short, when it did */
  warning: string | null;
}

const EXT_FORMAT: Record<string, BookFormat> = {
  ".epub": "epub",
  ".pdf": "pdf",
  ".mobi": "mobi",
  ".azw3": "azw3",
  ".azw": "azw3",
  ".cbz": "cbz",
};

/** Detect the container from its leading bytes. Extensions are never the authority. */
export async function detectBookFormat(filePath: string): Promise<BookFormat> {
  const handle = await fsp.open(filePath, "r").catch(() => null);
  if (!handle) return "unknown";
  try {
    const buf = Buffer.alloc(68);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead);
    if (head.length >= 5 && head.subarray(0, 5).toString("latin1") === "%PDF-") return "pdf";
    // MOBI/AZW3 are PalmDB: the type/creator sits at offset 60.
    if (head.length >= 68) {
      const palmType = head.subarray(60, 68).toString("latin1");
      if (palmType === "BOOKMOBI") return "mobi";
      if (palmType.startsWith("TPZ")) return "azw3";
    }
    if (head.length >= 2 && head[0] === 0x50 && head[1] === 0x4b) {
      // A ZIP is an EPUB only if it declares the EPUB mimetype; otherwise it is some other archive
      // (commonly a CBZ). Guessing "epub" from PK alone mislabels comics as books.
      const zipKind = await classifyZip(filePath);
      return zipKind === "epub" ? "epub" : zipKind === "unsafe" ? "unknown" : "cbz";
    }
    return "unknown";
  } finally {
    await handle.close();
  }
}

async function classifyZip(filePath: string): Promise<"epub" | "other" | "unsafe"> {
  try {
    const zip = await openBoundedEpubZip(filePath);
    const mimetype = zip.getEntry("mimetype");
    if (mimetype) {
      return zip.readText(mimetype, EPUB_ENTRY_READ_LIMITS.mimetype, "mimetype").trim() ===
        "application/epub+zip"
        ? "epub"
        : "other";
    }
    return zip.getEntry("META-INF/container.xml") !== null ? "epub" : "other";
  } catch (err) {
    return err instanceof EpubArchiveSafetyError ? "unsafe" : "other";
  }
}

interface OpfMeta {
  metadata?: Record<string, unknown>;
}

function asArray<T>(value: T | T[] | undefined): T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function textOf(node: unknown): string | null {
  if (node === null || node === undefined) return null;
  if (typeof node === "string") return node.trim() || null;
  if (typeof node === "number") return String(node);
  if (typeof node === "object") {
    const rec = node as Record<string, unknown>;
    const text = rec["#text"];
    if (typeof text === "string") return text.trim() || null;
    if (typeof text === "number") return String(text);
  }
  return null;
}

/** Parse an EPUB's OPF package document — the file's own statement of what it is. */
export function parseOpf(xml: string): Partial<BookTruth> {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    removeNSPrefix: true,
    trimValues: true,
  });
  const doc = parser.parse(xml) as { package?: OpfMeta };
  const metadata = doc.package?.metadata ?? {};

  const authors = asArray(metadata["creator"])
    .map((c) => textOf(c))
    .filter((v): v is string => Boolean(v));

  const statedIsbns: string[] = [];
  for (const node of asArray(metadata["identifier"])) {
    const raw = textOf(node);
    const scheme =
      typeof node === "object" && node !== null
        ? String((node as Record<string, unknown>)["@_scheme"] ?? "")
        : "";
    // UUIDs and publisher-local identifiers are not ISBN evidence. Explicit ISBN
    // declarations must survive parsing even when malformed; absence is different.
    if (scheme.toLowerCase() === "isbn" || /^urn:isbn:/i.test(raw ?? ""))
      statedIsbns.push((raw ?? "").replace(/^urn:isbn:/i, ""));
    else if (raw && /^(?:[\d\s-]{10,17}|[\d\s-]{9,16}[Xx])$/.test(raw)) statedIsbns.push(raw);
  }
  const canonicalIsbns = statedIsbns.map(canonicalBookIsbn);
  const isbnEvidenceInvalid =
    canonicalIsbns.some((value) => value === null) || new Set(canonicalIsbns).size > 1;
  const isbn = statedIsbns[0]?.replace(/[\s-]/gu, "").toUpperCase() ?? null;

  const dateText = asArray(metadata["date"])
    .map((d) => textOf(d))
    .find((v): v is string => Boolean(v));
  const yearMatch = dateText?.match(/(\d{4})/);

  // Series lives in <meta name="calibre:series"> (EPUB2) or belongs-to-collection (EPUB3).
  let series: string | null = null;
  let seriesPosition: number | null = null;
  for (const meta of asArray(metadata["meta"])) {
    const rec = meta as Record<string, unknown>;
    const name = String(rec["@_name"] ?? "");
    const property = String(rec["@_property"] ?? "");
    const content = rec["@_content"];
    if (name === "calibre:series" && typeof content === "string") series = content.trim() || null;
    if (name === "calibre:series_index" && content !== undefined) {
      const n = Number(content);
      if (Number.isFinite(n)) seriesPosition = n;
    }
    if (property === "belongs-to-collection") series = textOf(meta) ?? series;
    if (property === "group-position") {
      const n = Number(textOf(meta));
      if (Number.isFinite(n)) seriesPosition = n;
    }
  }

  return {
    title: textOf(metadata["title"]),
    authors,
    language: textOf(metadata["language"])?.toLowerCase() ?? null,
    publisher: textOf(metadata["publisher"]),
    publishedYear: yearMatch ? Number(yearMatch[1]) : null,
    isbn,
    ...(isbnEvidenceInvalid ? { isbnEvidenceInvalid: true } : {}),
    series,
    seriesPosition,
  };
}

/** Locate and read the OPF package document an EPUB's container points at. */
async function readOpf(filePath: string): Promise<string | null> {
  const zip = await openBoundedEpubZip(filePath);
  const container = zip.getEntry("META-INF/container.xml");
  let opfPath: string | null = null;
  if (container) {
    const parser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: "@_",
      removeNSPrefix: true,
    });
    const doc = parser.parse(
      zip.readText(container, EPUB_ENTRY_READ_LIMITS.containerXml, "container.xml")
    ) as {
      container?: { rootfiles?: { rootfile?: unknown } };
    };
    const rootfile = asArray(doc.container?.rootfiles?.rootfile)[0] as
      Record<string, unknown> | undefined;
    const full = rootfile?.["@_full-path"];
    if (typeof full === "string") opfPath = full;
  }
  const entry =
    (opfPath ? zip.getEntry(opfPath) : null) ??
    zip.getEntries().find((e) => e.entryName.toLowerCase().endsWith(".opf")) ??
    null;
  return entry ? zip.readText(entry, EPUB_ENTRY_READ_LIMITS.opf, "OPF package") : null;
}

/**
 * Full identification for one file. Never throws on a malformed book: a file that cannot be parsed
 * still returns its real format and a warning, because the import pipeline needs a verdict, not an
 * exception.
 */
export async function identifyBook(filePath: string): Promise<BookTruth> {
  const ext = path.extname(filePath).toLowerCase();
  const claimed = EXT_FORMAT[ext] ?? "unknown";
  const stat = await fsp.stat(filePath).catch(() => null);
  const format = await detectBookFormat(filePath);

  const base: BookTruth = {
    path: filePath,
    format,
    sizeBytes: stat?.size ?? 0,
    extensionMismatch: claimed !== "unknown" && claimed !== format,
    title: null,
    authors: [],
    language: null,
    publisher: null,
    publishedYear: null,
    isbn: null,
    series: null,
    seriesPosition: null,
    warning: null,
  };

  if (format === "unknown") {
    return { ...base, warning: "unrecognised container — not an ebook this engine can identify" };
  }
  if (base.extensionMismatch) {
    base.warning = `file claims ${claimed} but its content is ${format}`;
  }
  if (format === "mobi" || format === "azw3") {
    // MOBI/AZW3: EXTH records + the header full name (P3 closed). Only asserted values are copied.
    const meta = await readMobiMetadata(filePath);
    if (!meta)
      return { ...base, warning: base.warning ?? "MOBI container has no readable record 0" };
    return {
      ...base,
      title: meta.title,
      authors: meta.authors,
      language: meta.language,
      publisher: meta.publisher,
      publishedYear: meta.publishedYear,
      isbn: meta.isbn,
    };
  }
  if (format !== "epub") {
    // PDF carries metadata in a format this engine does not claim to parse. Reporting the real
    // container with no invented metadata is more useful than a confident guess.
    return base;
  }

  try {
    const opf = await readOpf(filePath);
    if (!opf)
      return { ...base, warning: base.warning ?? "EPUB has no readable OPF package document" };
    const parsed = parseOpf(opf);
    return { ...base, ...parsed, warning: base.warning };
  } catch (err) {
    return {
      ...base,
      warning: base.warning ?? `EPUB metadata unreadable: ${(err as Error).message}`,
    };
  }
}
