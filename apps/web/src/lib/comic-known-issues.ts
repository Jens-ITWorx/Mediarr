/**
 * OM067 — the "Add issue" checklist of ComicVine issues the library does not have yet.
 * Pure helpers: which explanation the dialog shows, and which checked issues one click adds.
 */
export type KnownIssuesStatus = "ok" | "no-volume" | "unconfigured" | "unavailable";

export interface KnownMissingIssue {
  externalId: string;
  issueIdentifier: string;
  title: string | null;
}

export interface KnownIssuesResponse {
  status: KnownIssuesStatus;
  missing: KnownMissingIssue[];
  knownTotal: number;
  inLibrary: number;
  unnumbered: number;
}

/** One click adds at most this many issues (each is its own existing add call). */
export const KNOWN_ISSUES_BATCH = 50;

export type KnownIssuesNoticeKey =
  | "comicKnownIssues.noVolume"
  | "comicKnownIssues.unconfigured"
  | "comicKnownIssues.unavailable"
  | "comicKnownIssues.allPresent"
  | null;

export function knownIssuesNotice(response: KnownIssuesResponse | undefined): KnownIssuesNoticeKey {
  if (!response) return null;
  if (response.status === "no-volume") return "comicKnownIssues.noVolume";
  if (response.status === "unconfigured") return "comicKnownIssues.unconfigured";
  if (response.status === "unavailable") return "comicKnownIssues.unavailable";
  return response.missing.length === 0 ? "comicKnownIssues.allPresent" : null;
}

/** The checked issues, in list order, bounded to one batch. Unknown ids are ignored. */
export function knownIssuesToAdd(
  missing: readonly KnownMissingIssue[],
  checked: ReadonlySet<string>
): KnownMissingIssue[] {
  return missing.filter((issue) => checked.has(issue.externalId)).slice(0, KNOWN_ISSUES_BATCH);
}
