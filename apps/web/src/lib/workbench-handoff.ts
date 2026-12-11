export interface WorkbenchSearch {
  integrity?: "unknown";
  mode?: string;
  ref?: string;
  importRoot?: string;
  importFolder?: string;
  importDomain?: "movie" | "series";
  importIdentity?: string;
  /** OM017: show only unregistered findings of this domain (a view filter, never authority). */
  domain?: UnregisteredDomainFilter;
}

export const UNREGISTERED_DOMAIN_FILTERS = ["movie", "series", "comic", "book", "audiobook", "music", "podcast", "creator", "rom"] as const;
export type UnregisteredDomainFilter = (typeof UNREGISTERED_DOMAIN_FILTERS)[number];

/** OM017: the Workbench link from a library header to its unregistered findings. */
export function unregisteredMediaHref(domain: UnregisteredDomainFilter): string {
  return `/workbench?integrity=unknown&domain=${domain}`;
}

/** OM017: findings filtered on the requested domain (all findings without a filter). */
export function filterByDomain<T extends { domain: string | null }>(candidates: readonly T[], domain: UnregisteredDomainFilter | undefined): T[] {
  return domain ? candidates.filter((candidate) => candidate.domain === domain) : [...candidates];
}

/** URL input is a review hint only. Registered-root containment is proved again by the server. */
export function parseWorkbenchSearch(raw: Record<string, unknown>): WorkbenchSearch {
  const result: WorkbenchSearch = {};
  if (raw.integrity === "unknown") result.integrity = "unknown";
  if ((UNREGISTERED_DOMAIN_FILTERS as readonly unknown[]).includes(raw.domain))
    result.domain = raw.domain as UnregisteredDomainFilter;
  for (const key of ["mode", "ref"] as const)
    if (typeof raw[key] === "string" && raw[key].length <= 200) result[key] = raw[key];
  if (
    typeof raw.importRoot !== "string" ||
    !raw.importRoot ||
    raw.importRoot.length > 200 ||
    typeof raw.importFolder !== "string" ||
    !raw.importFolder ||
    raw.importFolder.length > 2048 ||
    /^(?:[\\/]|[a-z]:)/i.test(raw.importFolder) ||
    raw.importFolder.split(/[\\/]/).some((part) => part === "..") ||
    typeof raw.importIdentity !== "string" ||
    !raw.importIdentity ||
    raw.importIdentity.length > 200 ||
    !["movie", "series"].includes(String(raw.importDomain))
  )
    return result;
  return {
    ...result,
    importRoot: raw.importRoot,
    importFolder: raw.importFolder,
    importDomain: raw.importDomain as "movie" | "series",
    importIdentity: raw.importIdentity,
  };
}
