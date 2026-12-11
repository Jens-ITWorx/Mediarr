/**
 * Audiobook sidecar generation. Mediarr owns identity truth, so it publishes rich DETERMINISTIC
 * local metadata (OPF / NFO / desc.txt) that Audiobookshelf can read from the folder without doing an
 * external lookup. All user-controlled text is XML/entity escaped so a hostile author/title/narrator
 * cannot inject markup or break the document.
 */

export interface AudiobookMeta {
  title: string;
  subtitle?: string | null;
  authors: string[];
  narrators: string[];
  series?: string | null;
  seriesPosition?: number | null;
  publisher?: string | null;
  publishedDate?: string | null;
  language?: string | null;
  isbn?: string | null;
  asin?: string | null;
  description?: string | null;
  abridged?: boolean | null;
}

function xml(v: string): string {
  return v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/** metadata.opf — the format Audiobookshelf reads for rich local metadata. */
export function buildOpf(meta: AudiobookMeta): string {
  const ids: string[] = [];
  if (meta.isbn) ids.push(`    <dc:identifier opf:scheme="ISBN">${xml(meta.isbn)}</dc:identifier>`);
  if (meta.asin) ids.push(`    <dc:identifier opf:scheme="ASIN">${xml(meta.asin)}</dc:identifier>`);
  const creators = meta.authors.map((a) => `    <dc:creator opf:role="aut">${xml(a)}</dc:creator>`);
  const narrators = meta.narrators.map((n) => `    <dc:contributor opf:role="nrt">${xml(n)}</dc:contributor>`);
  const seriesMeta: string[] = [];
  if (meta.series) {
    seriesMeta.push(`    <meta name="calibre:series" content="${xml(meta.series)}"/>`);
    if (meta.seriesPosition != null) seriesMeta.push(`    <meta name="calibre:series_index" content="${meta.seriesPosition}"/>`);
  }
  return [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="bookid">`,
    `  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:opf="http://www.idpf.org/2007/opf">`,
    `    <dc:title>${xml(meta.title)}</dc:title>`,
    ...(meta.subtitle ? [`    <dc:title opf:title-type="subtitle">${xml(meta.subtitle)}</dc:title>`] : []),
    ...creators,
    ...narrators,
    ...(meta.publisher ? [`    <dc:publisher>${xml(meta.publisher)}</dc:publisher>`] : []),
    ...(meta.publishedDate ? [`    <dc:date>${xml(meta.publishedDate)}</dc:date>`] : []),
    ...(meta.language ? [`    <dc:language>${xml(meta.language)}</dc:language>`] : []),
    ...(meta.description ? [`    <dc:description>${xml(meta.description)}</dc:description>`] : []),
    ...ids,
    ...seriesMeta,
    ...(meta.abridged != null ? [`    <meta name="mediarr:abridged" content="${meta.abridged ? "true" : "false"}"/>`] : []),
    `  </metadata>`,
    `</package>`,
    ``,
  ].join("\n");
}

/** desc.txt — a plain description Audiobookshelf will import. */
export function buildDescTxt(meta: AudiobookMeta): string {
  return (meta.description ?? "").trim() + "\n";
}

/** A minimal NFO for tools that read it (escaped). */
export function buildNfo(meta: AudiobookMeta): string {
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<audiobook>`,
    `  <title>${xml(meta.title)}</title>`,
    ...(meta.subtitle ? [`  <subtitle>${xml(meta.subtitle)}</subtitle>`] : []),
    ...meta.authors.map((a) => `  <author>${xml(a)}</author>`),
    ...meta.narrators.map((n) => `  <narrator>${xml(n)}</narrator>`),
    ...(meta.series ? [`  <series>${xml(meta.series)}</series>`] : []),
    ...(meta.seriesPosition != null ? [`  <seriesposition>${meta.seriesPosition}</seriesposition>`] : []),
    ...(meta.publisher ? [`  <publisher>${xml(meta.publisher)}</publisher>`] : []),
    ...(meta.language ? [`  <language>${xml(meta.language)}</language>`] : []),
    ...(meta.isbn ? [`  <isbn>${xml(meta.isbn)}</isbn>`] : []),
    ...(meta.asin ? [`  <asin>${xml(meta.asin)}</asin>`] : []),
    `</audiobook>`,
    ``,
  ].join("\n");
}

export interface SidecarFile {
  name: string;
  content: string;
}

/** The sidecar set for an edition per policy (which kinds to emit). */
export function buildSidecars(meta: AudiobookMeta, policy: { opf?: boolean; nfo?: boolean; desc?: boolean } = { opf: true, desc: true }): SidecarFile[] {
  const out: SidecarFile[] = [];
  if (policy.opf) out.push({ name: "metadata.opf", content: buildOpf(meta) });
  if (policy.desc && meta.description) out.push({ name: "desc.txt", content: buildDescTxt(meta) });
  if (policy.nfo) out.push({ name: "audiobook.nfo", content: buildNfo(meta) });
  return out;
}
