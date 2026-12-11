import { parseIssueIdentifier, type ComicIssueDescriptor } from "@mediarr/comics";

/**
 * OM067 — the provider's known issues of a volume that are not yet in the library, so "Add issue"
 * can offer a checklist instead of an empty form. Matching uses the shared issue sort key, so "1",
 * "001" and "1.0" are the same issue while "1" and "1.5" or "Annual 1" stay distinct. Issues the
 * provider lists without a number cannot be matched honestly and are left out (counted).
 */
export interface KnownMissingIssue {
  externalId: string;
  issueIdentifier: string;
  title: string | null;
}

export interface KnownIssuesDiff {
  missing: KnownMissingIssue[];
  knownTotal: number;
  inLibrary: number;
  unnumbered: number;
}

export function diffKnownIssues(
  provider: readonly ComicIssueDescriptor[],
  libraryIdentifiers: readonly string[]
): KnownIssuesDiff {
  const owned = new Set(libraryIdentifiers.map((value) => parseIssueIdentifier(value).sortKey));
  const seen = new Set<string>();
  const missing: Array<KnownMissingIssue & { sortKey: string }> = [];
  let unnumbered = 0;
  let inLibrary = 0;
  for (const issue of provider) {
    const identifier = issue.issueIdentifier.trim();
    if (!identifier) {
      unnumbered += 1;
      continue;
    }
    const { sortKey } = parseIssueIdentifier(identifier);
    if (seen.has(sortKey)) continue;
    seen.add(sortKey);
    if (owned.has(sortKey)) {
      inLibrary += 1;
      continue;
    }
    missing.push({
      externalId: issue.externalId,
      issueIdentifier: identifier,
      title: issue.title?.trim() ? issue.title.trim() : null,
      sortKey,
    });
  }
  missing.sort((a, b) => a.sortKey.localeCompare(b.sortKey));
  return {
    missing: missing.map(({ sortKey: _sortKey, ...rest }) => rest),
    knownTotal: seen.size,
    inLibrary,
    unnumbered,
  };
}

/** The ComicVine volume id from a series alias ("4050-123" or "123"); null when not a volume id. */
export function comicVineVolumeLocator(alias: string | null | undefined): string | null {
  const value = alias?.trim() ?? "";
  const match = /^(?:4050-)?([1-9][0-9]{0,11})$/.exec(value);
  return match ? match[1]! : null;
}
