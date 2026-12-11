/**
 * ST045 — an indexer can be switched off per media domain. The server lists the domains it is OFF
 * for; an older server (or fixture) that sends nothing means "on for every domain".
 */
import { COVERAGE_DOMAINS, type CoverageDomain } from "./indexer-coverage.js";

export type IndexerDomain = CoverageDomain;
export const INDEXER_DOMAINS: readonly IndexerDomain[] = COVERAGE_DOMAINS;

/** Tolerant read: missing, malformed or unknown entries never switch a domain off. */
export function disabledDomainsOf(row: { disabledDomains?: unknown }): IndexerDomain[] {
  const value = row.disabledDomains;
  if (!Array.isArray(value)) return [];
  return INDEXER_DOMAINS.filter((domain) => value.includes(domain));
}

export function indexerServesDomain(row: { disabledDomains?: unknown }, domain: IndexerDomain): boolean {
  return !disabledDomainsOf(row).includes(domain);
}

/** The new OFF list after flipping one switch, in canonical order. */
export function withDomainSwitched(
  disabled: readonly IndexerDomain[],
  domain: IndexerDomain,
  on: boolean
): IndexerDomain[] {
  return INDEXER_DOMAINS.filter((candidate) =>
    candidate === domain ? !on : disabled.includes(candidate)
  );
}

/**
 * Domains for which every enabled indexer is switched off: nothing is searched there any more.
 * With no enabled indexer at all there is nothing to switch, so nothing is reported.
 */
export function domainsSwitchedOffEverywhere(
  rows: readonly { enabled: boolean; disabledDomains?: unknown }[]
): IndexerDomain[] {
  const enabled = rows.filter((row) => row.enabled);
  if (enabled.length === 0) return [];
  return INDEXER_DOMAINS.filter((domain) => enabled.every((row) => !indexerServesDomain(row, domain)));
}
