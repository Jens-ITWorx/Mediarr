import { canonicalBookIsbn } from "@mediarr/contracts";

export type BookAddInput =
  | { kind: "text"; query: string }
  | { kind: "isbn"; query: string; isbn: string }
  /** OM025: an exact Open Library work/edition key or Goodreads book id, searched as that identifier */
  | { kind: "work-key" | "edition-key" | "goodreads"; query: string; id: string }
  | { kind: "invalid-isbn" | "unsupported-link"; query: null };

/** Normalize identifiers for governed WORK search. Never fetch a pasted URL or select an edition. */
export function bookAddInput(raw: string): BookAddInput {
  const text = raw.trim();
  let isbn: string | null = null;
  const labelled = /^ISBN(?:[\s-]?1[03])?(?:\s*:\s*|\s+)(.*)$/i.exec(text);
  const bare = text.replace(/[\s-]/gu, "");
  if (labelled || (/^[\dX]+$/i.test(bare) && [10, 13].includes(bare.length))) {
    isbn = canonicalBookIsbn(labelled ? labelled[1] : text);
    return isbn ? { kind: "isbn", query: `isbn:${isbn}`, isbn } : { kind: "invalid-isbn", query: null };
  }
  const linkLike = /^(?:[a-z][a-z\d+.-]*:\/\/|file:|javascript:|data:|\/\/|www\.|(?:[^/\s]+@)?(?:[a-z\d-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#]|$))/i.test(text);
  if (linkLike) {
    try {
      const url = new URL(/^https?:\/\//i.test(text) ? text : text.startsWith("//") ? `https:${text}` : `https://${text}`);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port)
        return { kind: "unsupported-link", query: null };
      // OM025: a Goodreads book link names its numeric id; Open Library indexes that id exactly.
      if (["goodreads.com", "www.goodreads.com"].includes(url.hostname)) {
        const goodreads = /^\/book\/show\/([1-9][0-9]{0,11})(?:[-.][^/]*)?\/?$/.exec(url.pathname);
        return goodreads
          ? { kind: "goodreads", query: `id_goodreads:${goodreads[1]}`, id: goodreads[1]! }
          : { kind: "unsupported-link", query: null };
      }
      if (!["openlibrary.org", "www.openlibrary.org"].includes(url.hostname))
        return { kind: "unsupported-link", query: null };
      const work = /^\/works\/(OL[1-9][0-9]{0,11}W)(?:\/[^/]*)?\/?$/.exec(url.pathname);
      if (work) return { kind: "work-key", query: `key:"/works/${work[1]}"`, id: work[1]! };
      const edition = /^\/books\/(OL[1-9][0-9]{0,11}M)(?:\/[^/]*)?\/?$/.exec(url.pathname);
      if (edition) return { kind: "edition-key", query: `edition_key:${edition[1]}`, id: edition[1]! };
      const match = /^\/isbn\/([^/]+)\/?$/.exec(url.pathname);
      if (!match) return { kind: "unsupported-link", query: null };
      isbn = canonicalBookIsbn(decodeURIComponent(match[1]!).replace(/\.json$/i, ""));
      return isbn ? { kind: "isbn", query: `isbn:${isbn}`, isbn } : { kind: "invalid-isbn", query: null };
    } catch {
      return { kind: "unsupported-link", query: null };
    }
  }
  return { kind: "text", query: text };
}
