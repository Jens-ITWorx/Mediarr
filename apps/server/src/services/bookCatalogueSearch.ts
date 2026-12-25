import { createHash } from "node:crypto";
import {
  providerCacheTtlMs,
  RateLimitError,
  type OpenLibraryProvider,
  type OpenLibraryWorkHit,
  type ProviderGovernor,
} from "@mediarr/metadata";
import { CircuitOpenError, HttpRequestError } from "@mediarr/networking";

type Catalogue = Pick<OpenLibraryProvider, "searchWorks">;
const lifetime = providerCacheTtlMs("openlibrary");
const maxEntries = 64;
const maxEntryBytes = 64 * 1024;

function isOutage(error: unknown): boolean {
  if (error instanceof RateLimitError || error instanceof CircuitOpenError) return true;
  if (!(error instanceof HttpRequestError)) return false;
  const status = error.statusCode;
  if (status != null) return status === 408 || status === 429 || (status >= 500 && status < 600);
  const cause = error.cause as { name?: string; code?: string } | undefined;
  return cause?.name === "TimeoutError" ||
    /^(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)$/.test(cause?.code ?? "");
}

/**
 * Add requires Open Library Work IDs. An unrelated provider's volume ID cannot
 * substitute for one. Keep only the public provider hits in memory, never the
 * query, local ownership or artwork tokens. Always try the governed read first.
 */
export function createBookCatalogueSearch(now = Date.now) {
  const entries = new Map<string, { provider: Catalogue; expires: number; hits: string }>();
  return async (
    provider: Catalogue,
    governor: Pick<ProviderGovernor, "schedule">,
    userId: string | undefined,
    query: string,
    limit: number
  ) => {
    const key = userId
      ? createHash("sha256").update(JSON.stringify([userId, query, limit])).digest("hex")
      : null;
    let hits: OpenLibraryWorkHit[];
    try {
      hits = await governor.schedule("openlibrary", "foreground", () => provider.searchWorks(query, limit));
    } catch (error) {
      const previous = key && entries.get(key);
      if (!previous || previous.provider !== provider || previous.expires <= now() || !isOutage(error))
        throw error;
      return { hits: JSON.parse(previous.hits) as OpenLibraryWorkHit[], cached: true };
    }

    if (key) {
      // A newer empty or oversized result must invalidate any previous match.
      entries.delete(key);
      if (hits.length && hits.length <= limit) {
        const payload = JSON.stringify(hits);
        if (Buffer.byteLength(payload) <= maxEntryBytes) {
          if (entries.size >= maxEntries) entries.delete(entries.keys().next().value!);
          entries.set(key, { provider, expires: now() + lifetime, hits: payload });
        }
      }
    }
    return { hits, cached: false };
  };
}
