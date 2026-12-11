import type { Db, IndexersTable } from "@mediarr/database";
import type { SearchIntent } from "./planner.js";

/**
 * ST045 — an indexer can be switched off per media domain, so a book tracker is never asked for
 * films. The row stores the domains it is OFF for; everything else (including a domain added later)
 * stays on. Every search and RSS path selects its indexers through this module.
 */
export const INDEXER_DOMAINS = ["movie", "series", "music", "audiobook", "book", "comic"] as const;
export type IndexerDomain = (typeof INDEXER_DOMAINS)[number];

const KNOWN = new Set<string>(INDEXER_DOMAINS);

export function isIndexerDomain(value: unknown): value is IndexerDomain {
  return typeof value === "string" && KNOWN.has(value);
}

/** Unknown, malformed or missing storage means "on everywhere": a parse failure never hides an indexer. */
export function parseDisabledDomains(raw: string | null | undefined): IndexerDomain[] {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return [];
    return INDEXER_DOMAINS.filter((domain) => value.includes(domain));
  } catch {
    return [];
  }
}

/** Canonical storage form: known domains only, in a stable order, no duplicates. */
export function serializeDisabledDomains(domains: readonly string[]): string {
  return JSON.stringify(INDEXER_DOMAINS.filter((domain) => domains.includes(domain)));
}

/**
 * Which switch governs a search domain. Anime is searched as series; adult and other have no
 * switch and stay governed only by the indexer's overall enabled flag and its categories.
 */
export function indexerDomainFor(domain: SearchIntent["domain"]): IndexerDomain | null {
  if (domain === "anime") return "series";
  return isIndexerDomain(domain) ? domain : null;
}

export function indexerServesDomain(
  indexer: Pick<IndexersTable, "disabled_domains">,
  domain: SearchIntent["domain"]
): boolean {
  const governed = indexerDomainFor(domain);
  return governed === null || !parseDisabledDomains(indexer.disabled_domains).includes(governed);
}

/** Enabled indexers that are switched on for the domain (connection or transaction). */
export async function indexersForDomain(
  db: Db,
  domain: SearchIntent["domain"]
): Promise<IndexersTable[]> {
  const rows = await db.selectFrom("indexers").selectAll().where("enabled", "=", 1).execute();
  return rows.filter((row) => indexerServesDomain(row, domain));
}
