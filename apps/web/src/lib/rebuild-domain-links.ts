/** OP118: direct links to one domain's rebuild section on the recovery page. */
export const REBUILD_DOMAINS = ["music", "book", "audiobook", "comic", "podcast", "creator", "rom"] as const;
export type RebuildDomain = (typeof REBUILD_DOMAINS)[number];

const PREFIX = "rebuild-";

/** Stable element id / URL hash for a domain's existing-library section. */
export function rebuildDomainAnchor(domain: string): string {
  return `${PREFIX}${domain.replace(/[^a-z0-9-]/gi, "-").toLowerCase()}`;
}

/** The domain a location hash points at, or null for anything that is not a known rebuild domain. */
export function rebuildDomainFromHash(hash: string): RebuildDomain | null {
  const value = hash.replace(/^#/, "");
  if (!value.startsWith(PREFIX)) return null;
  const domain = value.slice(PREFIX.length);
  return (REBUILD_DOMAINS as readonly string[]).includes(domain) ? (domain as RebuildDomain) : null;
}
