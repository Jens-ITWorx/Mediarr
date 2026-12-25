import type { DecisionTarget, DomainMatcher, ParsedRelease } from "@mediarr/release-engine";
import type { BookFormat } from "./identify.js";
import { canonicalBookIsbn } from "./isbn.js";

/**
 * Book release matching — the DOMAIN-SPECIFIC identity semantics the Books domain supplies to the
 * SHARED Release Intelligence (DecisionEngine). It never builds a parallel scoring engine: it parses
 * a book release title, matches it against a wanted Work/Edition + desired FORMAT, and returns a
 * `DomainMatcher` the engine uses in place of its video title/season/episode logic (marked
 * `nonVideo`, so the video quality ladder is bypassed while format score/size/seeders still apply).
 *
 * Format is treated as evidence, never as an assumption. A release that explicitly advertises its
 * formats is matched against the desired one; a release that says nothing is accepted with recorded
 * evidence that the format is UNVERIFIED, and the real format is proven from the file's bytes at
 * import. That ordering is what stops "it was called .epub" from becoming "we filed it as an EPUB".
 */

export type DesiredFormat = Extract<BookFormat, "epub" | "pdf" | "mobi" | "azw3">;

export const SUPPORTED_FORMATS: DesiredFormat[] = ["epub", "pdf", "azw3", "mobi"];

export interface ParsedBookRelease {
  author: string | null;
  title: string;
  series: string | null;
  seriesPosition: number | null;
  year: number | null;
  /** every format the release ADVERTISES; empty when it advertises none */
  formats: DesiredFormat[];
  language: string | null;
  isbn: string | null;
  /** retail/proper/repack-style quality hints a policy may score */
  tags: string[];
}

const FORMAT_TOKENS: { re: RegExp; format: DesiredFormat }[] = [
  { re: /\b(?:epub3?|e-?pub)\b/i, format: "epub" },
  { re: /\bpdf\b/i, format: "pdf" },
  { re: /\bazw3?\b/i, format: "azw3" },
  { re: /\b(?:mobi|kindle)\b/i, format: "mobi" },
];
const LANG_TOKENS = /\b(english|german|french|spanish|italian|dutch|russian|swedish|polish)\b/i;
const TAG_TOKENS =
  /\b(retail|proper|repack|v\d+|unabridged|illustrated|annotated|anniversary|revised)\b/gi;

function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(the|a|an)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Parse a book release title into author/title/format/edition evidence (best effort). */
export function parseBookRelease(rawTitle: string): ParsedBookRelease {
  // Strip only the archive wrapper. A trailing book extension is a format claim
  // too; the title cleanup below removes it after collecting format evidence.
  const cleaned = rawTitle
    .replace(/\.(rar|zip|7z)$/i, "")
    .replace(/_/g, " ")
    .replace(/\.(?![0-9])|(?<![0-9])\./g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const formats: DesiredFormat[] = [];
  for (const { re, format } of FORMAT_TOKENS) {
    if (re.test(cleaned) && !formats.includes(format)) formats.push(format);
  }

  // Keep the complete explicitly stated token: truncating a malformed suffix
  // could turn an invalid declaration into valid matching Edition evidence.
  const isbnMatch =
    cleaned.match(/\bisbn(?:[\s-]?(?:10|13)(?=[\s:]))?[\s:-]*([^\s()[\]{}]+)/i) ??
    cleaned.match(/\b(97[89][\d-]+|\d{9}[\dXx])\b/i);
  const isbn = isbnMatch ? isbnMatch[1]!.replace(/-/g, "") : null;

  const yearMatch = cleaned.match(/\((\d{4})\)/) ?? cleaned.match(/\b((?:1[5-9]|20)\d{2})\b/);
  const year = yearMatch ? Number(yearMatch[1]) : null;

  const langMatch = LANG_TOKENS.exec(cleaned);
  const tags = [...cleaned.matchAll(TAG_TOKENS)].map((m) => m[0]!.toLowerCase());

  // strip bracketed/parenthesised groups (formats, years, tags live there) to expose author/title
  const bare = cleaned
    .replace(/[([{][^)\]}]*[)\]}]/g, " ")
    .replace(new RegExp(FORMAT_TOKENS.map((f) => f.re.source).join("|"), "gi"), " ")
    .replace(/\s+/g, " ")
    .trim();

  const parts = bare
    .split(/\s+-\s+/)
    .map((p) => p.trim())
    .filter(Boolean);
  let author: string | null = null;
  let series: string | null = null;
  let seriesPosition: number | null = null;
  let title = bare;

  if (parts.length >= 3) {
    author = parts[0]!;
    const m = parts[1]!.match(/^(.*?)[\s#]*(\d+(?:\.\d+)?)$/);
    series = m ? m[1]!.trim() || null : parts[1]!;
    seriesPosition = m ? Number(m[2]) : null;
    title = parts.slice(2).join(" - ");
  } else if (parts.length === 2) {
    author = parts[0]!;
    title = parts[1]!;
  }

  return {
    author,
    title: title.trim(),
    series,
    seriesPosition,
    year,
    formats,
    language: langMatch ? langMatch[0]!.toLowerCase() : null,
    isbn,
    tags,
  };
}

export interface BookMatcherOptions {
  /** canonical work title */
  title: string;
  author: string | null;
  aliases?: string[];
  /** the format this acquisition intends to fulfil — carried durably from the target, not guessed */
  desiredFormat: DesiredFormat;
  /** when the wanted edition is known, its ISBN is decisive evidence */
  isbn?: string | null;
  language?: string | null;
  year?: number | null;
}

/**
 * Identity + format matching for a wanted Work/Edition in ONE format.
 *
 * The rules, in order of strength:
 *  - an ISBN stated by BOTH sides must agree — it identifies an edition, so a mismatch is a different
 *    edition and never an acceptable substitute;
 *  - the title must match the work (or one of its aliases);
 *  - an author stated by both sides must agree, which is what stops a same-titled book by another
 *    author being grabbed;
 *  - the release must not advertise a format set that EXCLUDES the desired one.
 */
export function bookFormatMatcher(opts: BookMatcherOptions): DomainMatcher {
  const wantedTitle = normalize(opts.title);
  const wantedAuthor = opts.author ? normalize(opts.author) : null;
  const aliases = (opts.aliases ?? []).map(normalize);
  const wantedIsbn = canonicalBookIsbn(opts.isbn);

  return {
    nonVideo: true,
    matchIdentity(_parsed: ParsedRelease, rawTitle: string, _target: DecisionTarget) {
      const parsed = parseBookRelease(rawTitle);
      // Indexers also publish "title - author". Reverse the two-name interpretation only when
      // BOTH exact canonical identities establish it; a title substring cannot authorize a
      // different author, and a multi-part series name must not be guessed into this order.
      const reversed =
        wantedAuthor != null &&
        parsed.author != null &&
        parsed.series == null &&
        parsed.seriesPosition == null &&
        normalize(parsed.title) === wantedAuthor &&
        [wantedTitle, ...aliases].includes(normalize(parsed.author));
      const release = reversed ? { ...parsed, title: parsed.author!, author: parsed.title } : parsed;
      const evidence: Record<string, unknown> = {
        desiredFormat: opts.desiredFormat,
        releaseFormats: release.formats,
        parsedAuthor: release.author,
        parsedTitle: release.title,
      };

      const releaseIsbn = canonicalBookIsbn(release.isbn);
      if (opts.isbn != null && (!wantedIsbn || (release.isbn != null && !releaseIsbn))) {
        return {
          ok: false,
          reason:
            "The stated wanted or release ISBN syntax/check digit is invalid; review the Edition evidence",
          evidence,
        };
      }
      if (wantedIsbn && releaseIsbn && releaseIsbn !== wantedIsbn) {
        return {
          ok: false,
          reason: `ISBN ${releaseIsbn} is a different edition than the wanted ${wantedIsbn}`,
          evidence,
        };
      }
      if (wantedIsbn && releaseIsbn === wantedIsbn) evidence["isbnMatch"] = true;

      const releaseTitle = normalize(release.title);
      const haystack = normalize(rawTitle);
      const titleOk =
        releaseTitle.length > 0 &&
        (releaseTitle === wantedTitle ||
          releaseTitle.includes(wantedTitle) ||
          wantedTitle.includes(releaseTitle) ||
          haystack.includes(wantedTitle) ||
          aliases.some((a) => a.length > 0 && (releaseTitle === a || haystack.includes(a))));
      if (!titleOk) {
        return {
          ok: false,
          reason: `title "${release.title}" does not match "${opts.title}"`,
          evidence,
        };
      }

      if (wantedAuthor && release.author) {
        const releaseAuthor = normalize(release.author);
        const authorOk =
          releaseAuthor === wantedAuthor ||
          releaseAuthor.includes(wantedAuthor) ||
          wantedAuthor.includes(releaseAuthor);
        if (!authorOk) {
          return {
            ok: false,
            reason: `author "${release.author}" does not match "${opts.author}"`,
            evidence,
          };
        }
        evidence["authorMatch"] = true;
      }

      // Format: only a release that advertises formats can be excluded on format. One that says
      // nothing is allowed through with the uncertainty RECORDED — the bytes decide at import.
      if (release.formats.length > 0 && !release.formats.includes(opts.desiredFormat)) {
        return {
          ok: false,
          reason: `release offers ${release.formats.join("/")}, not the wanted ${opts.desiredFormat}`,
          evidence,
        };
      }
      evidence["formatVerified"] = release.formats.includes(opts.desiredFormat);
      if (!evidence["formatVerified"]) {
        evidence["formatNote"] =
          "release does not state its format; the real format is proven from file content at import";
      }

      if (opts.year != null && release.year != null && Math.abs(opts.year - release.year) > 1) {
        evidence["yearDelta"] = release.year - opts.year;
      }
      if (
        opts.language &&
        release.language &&
        !release.language.startsWith(opts.language.slice(0, 2))
      ) {
        return {
          ok: false,
          reason: `release language ${release.language} does not match wanted ${opts.language}`,
          evidence,
        };
      }

      return { ok: true, evidence };
    },
  };
}
