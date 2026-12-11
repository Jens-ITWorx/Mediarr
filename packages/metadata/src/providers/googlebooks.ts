import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import { CredentialMissingError, MetadataNoMatchError, RateLimitError } from "../governance.js";
import type { MetadataLookup, MetadataProvider, ProviderFieldValues } from "../orchestrator.js";
import { splitIsbns } from "./openlibrary.js";

/**
 * Google Books (master TODO 352) — the second book/audiobook provider. It sits BELOW Open Library
 * in the fallback matrix, so its values only fill fields Open Library left empty (descriptions,
 * page counts, publishers) and otherwise appear as conflict candidates. Opt-in: it is used only
 * once the owner configures their own API key, so book titles never reach Google by default.
 *
 *  - alias lookup (volume id or ISBN) -> GET /volumes/{id} | /volumes?q=isbn:{isbn}
 *  - title lookup                     -> GET /volumes?q=intitle:{title}&maxResults=1
 */
const ENDPOINT = "https://www.googleapis.com/books/v1";
const VOLUME_ID = /^[A-Za-z0-9_-]{12}$/;
const ISBN = /^(?:\d{9}[\dXx]|\d{13})$/;

interface VolumeInfo {
  title?: string;
  subtitle?: string;
  authors?: string[];
  publisher?: string;
  publishedDate?: string;
  description?: string;
  industryIdentifiers?: { type?: string; identifier?: string }[];
  pageCount?: number;
  categories?: string[];
  language?: string;
  imageLinks?: { thumbnail?: string; small?: string; medium?: string; large?: string };
}
interface Volume {
  id?: string;
  volumeInfo?: VolumeInfo;
}

export class GoogleBooksProvider implements MetadataProvider {
  readonly key = "googlebooks";
  readonly domains = ["book", "audiobook"];
  readonly #endpoint: string;
  readonly #getApiKey: () => Promise<string | null>;

  constructor(
    private readonly http: HttpRequester,
    opts: { getApiKey: () => Promise<string | null>; endpoint?: string }
  ) {
    this.#endpoint = opts.endpoint ?? ENDPOINT;
    this.#getApiKey = opts.getApiKey;
  }

  async fetch(
    lookup: MetadataLookup,
    opts?: { signal?: AbortSignal }
  ): Promise<ProviderFieldValues> {
    const apiKey = await this.#getApiKey();
    if (!apiKey) throw new CredentialMissingError("googlebooks");
    const alias = lookup.aliasValue?.replace(/-/g, "");
    const key = `key=${encodeURIComponent(apiKey)}`;
    const url =
      alias && VOLUME_ID.test(lookup.aliasValue!)
        ? `${this.#endpoint}/volumes/${lookup.aliasValue}?${key}`
        : alias && ISBN.test(alias)
          ? `${this.#endpoint}/volumes?q=isbn:${alias}&maxResults=1&${key}`
          : lookup.title
            ? `${this.#endpoint}/volumes?q=${encodeURIComponent(`intitle:${lookup.title}`)}&maxResults=1&printType=books&${key}`
            : null;
    if (!url) throw new Error("googlebooks: need a volume id, an ISBN or a title");
    let res;
    try {
      res = await this.http.request(url, {
        method: "GET",
        headers: { accept: "application/json" },
        ...(opts?.signal ? { signal: opts.signal } : {}),
      });
    } catch (err) {
      if (err instanceof HttpRequestError && err.statusCode === 429)
        throw new RateLimitError("googlebooks", 60_000);
      throw err;
    }
    const body = res.json() as Volume & { items?: Volume[] };
    const volume = body.volumeInfo ? body : body.items?.[0];
    if (!volume?.volumeInfo || !volume.id) throw new MetadataNoMatchError("googlebooks");
    return mapVolume(volume, Boolean(alias));
  }
}

function mapVolume(volume: Volume, byIdentifier: boolean): ProviderFieldValues {
  const info = volume.volumeInfo!;
  const fields: Record<string, unknown> = {};
  if (info.title) fields.title = info.subtitle ? `${info.title}: ${info.subtitle}` : info.title;
  if (info.authors?.length) fields.author = info.authors.join(", ");
  const year = /^(\d{4})/.exec(info.publishedDate ?? "");
  if (year) fields.year = Number(year[1]);
  if (info.publishedDate && /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(info.publishedDate))
    fields.publishDate = info.publishedDate;
  if (info.description) fields.overview = info.description.replace(/<[^>]+>/g, "").trim();
  if (info.publisher) fields.publisher = info.publisher;
  if (info.pageCount && info.pageCount > 0) fields.pageCount = info.pageCount;
  if (info.categories?.length) fields.genres = info.categories.slice(0, 12);
  if (info.language && /^[a-z]{2,3}$/.test(info.language)) fields.language = info.language;
  const ids = (info.industryIdentifiers ?? [])
    .map((entry) => entry.identifier ?? "")
    .filter(Boolean);
  const { isbn10, isbn13 } = splitIsbns(ids);
  if (isbn13) fields.isbn13 = isbn13;
  if (isbn10) fields.isbn10 = isbn10;
  const image =
    info.imageLinks?.large ??
    info.imageLinks?.medium ??
    info.imageLinks?.small ??
    info.imageLinks?.thumbnail;
  // Google serves http:// image links; only an https form is ever recorded.
  if (image) fields.cover = image.replace(/^http:\/\//, "https://");
  const aliases: { namespace: string; value: string }[] = [
    { namespace: "google-books", value: volume.id! },
  ];
  if (isbn13) aliases.push({ namespace: "isbn", value: isbn13 });
  else if (isbn10) aliases.push({ namespace: "isbn", value: isbn10 });
  return { fields, aliases, confidence: byIdentifier ? 0.8 : 0.55 };
}
