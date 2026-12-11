/**
 * SN069: a SUGGESTED remote-to-local path mapping for a download-client save folder that Mediarr
 * cannot reach. Pure: it compares the folder the client reports with the root folders Mediarr
 * knows and looks for the longest leading run of the client's path segments that also appears,
 * in order, inside a root folder path. The run is the shared part of both views of the same
 * share ("/data" in the client container is "/mnt/user/data" here). It only proposes text; the
 * operator decides and saves the mapping in the download-client settings.
 */
export interface PathMappingSuggestion {
  remotePrefix: string;
  localPrefix: string;
  /** the root folder the suggestion was derived from */
  rootPath: string;
  /** how many path segments matched (higher = more certain) */
  matchedSegments: number;
}

interface SplitPath {
  /** "" for a POSIX path, "C:" for a Windows drive, "\\\\host\\share" for a UNC path */
  head: string;
  separator: "/" | "\\";
  segments: string[];
}

function split(raw: string): SplitPath | null {
  const value = raw.trim();
  if (!value) return null;
  const unc = /^\\\\[^\\/]+[\\/][^\\/]+/.exec(value);
  const drive = /^[A-Za-z]:(?=[\\/]|$)/.exec(value);
  if (!unc && !drive && !value.startsWith("/")) return null; // only absolute paths are comparable
  const head = unc ? unc[0].replace(/\//g, "\\") : drive ? drive[0].toUpperCase() : "";
  const rest = value.slice(unc ? unc[0].length : drive ? drive[0].length : 0);
  const separator = unc || drive || (value.includes("\\") && !value.includes("/")) ? "\\" : "/";
  const segments = rest.split(/[\\/]+/).filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.includes("..")) return null;
  return { head, separator, segments };
}

function join(path: SplitPath, count: number): string {
  const body = path.segments.slice(0, count).join(path.separator);
  return `${path.head}${path.separator}${body}`;
}

/** Segment comparison ignores case only for Windows-style paths. */
function same(a: string, b: string, caseless: boolean): boolean {
  return caseless ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function suggestPathMapping(
  remotePath: string,
  rootPaths: readonly string[],
  existing: readonly { remotePrefix: string; localPrefix: string }[] = []
): PathMappingSuggestion | null {
  const remote = split(remotePath);
  if (!remote || remote.segments.length === 0) return null;
  const caseless = remote.separator === "\\";
  let best: PathMappingSuggestion | null = null;
  for (const rootPath of rootPaths) {
    const root = split(rootPath);
    if (!root || root.segments.length === 0) continue;
    for (let start = 0; start < root.segments.length; start++) {
      let run = 0;
      while (
        run < remote.segments.length &&
        start + run < root.segments.length &&
        same(remote.segments[run]!, root.segments[start + run]!, caseless)
      )
        run++;
      if (run === 0) continue;
      const remotePrefix = join(remote, run);
      const localPrefix = join(root, start + run);
      // identical prefixes need no mapping: the folder is the same on both sides
      if (remotePrefix === localPrefix) continue;
      if (
        !best ||
        run > best.matchedSegments ||
        (run === best.matchedSegments && localPrefix.length < best.localPrefix.length)
      )
        best = { remotePrefix, localPrefix, rootPath, matchedSegments: run };
    }
  }
  if (!best) return null;
  // a mapping that is already configured is not a new suggestion
  if (
    existing.some(
      (mapping) =>
        mapping.remotePrefix.replace(/[\\/]+$/, "") === best!.remotePrefix &&
        mapping.localPrefix.replace(/[\\/]+$/, "") === best!.localPrefix
    )
  )
    return null;
  return best;
}

export interface PathMapping {
  remotePrefix: string;
  localPrefix: string;
}

export interface ObservedFolderSuggestion {
  /** the save folder running downloads report that Mediarr cannot reach */
  remotePath: string;
  jobs: number;
  suggestion: PathMappingSuggestion;
}

/**
 * ST053: suggestions from the save folders that running downloads report (the client path
 * validation's `observed` list). Only folders that are unmapped or unreachable count; folders that
 * lead to the same mapping are merged (their job counts added), so one mapping is proposed once.
 */
export function suggestionsFromObserved(
  observed: readonly { remotePath: string; jobs: number; check: string }[],
  rootPaths: readonly string[],
  existing: readonly PathMapping[] = []
): ObservedFolderSuggestion[] {
  const merged = new Map<string, ObservedFolderSuggestion>();
  for (const folder of observed) {
    if (folder.check === "ok") continue;
    const suggestion = suggestPathMapping(folder.remotePath, rootPaths, existing);
    if (!suggestion) continue;
    const key = `${suggestion.remotePrefix}\u0000${suggestion.localPrefix}`;
    const jobs = Number.isFinite(folder.jobs) && folder.jobs > 0 ? folder.jobs : 0;
    const known = merged.get(key);
    if (known) known.jobs += jobs;
    else merged.set(key, { remotePath: folder.remotePath, jobs, suggestion });
  }
  return [...merged.values()].sort(
    (a, b) => b.suggestion.matchedSegments - a.suggestion.matchedSegments || b.jobs - a.jobs
  );
}

const trimmed = (value: string) => value.trim().replace(/[\\/]+$/, "");

/**
 * ST053: where a chosen suggestion goes in the download-client form, without saving anything.
 * An empty primary mapping is filled first, then an empty extra row, else a new extra row. Returns
 * null when the mapping is already in the form or the form has no room for another one.
 */
export function placeSuggestion(
  form: { primary: PathMapping; additional: readonly PathMapping[] },
  suggestion: PathMapping,
  maxAdditional = 15
): { primary: PathMapping; additional: PathMapping[] } | null {
  const wanted = { remotePrefix: suggestion.remotePrefix, localPrefix: suggestion.localPrefix };
  const present = [form.primary, ...form.additional].some(
    (mapping) =>
      trimmed(mapping.remotePrefix) === trimmed(wanted.remotePrefix) &&
      trimmed(mapping.localPrefix) === trimmed(wanted.localPrefix)
  );
  if (present) return null;
  const empty = (mapping: PathMapping) => !mapping.remotePrefix.trim() && !mapping.localPrefix.trim();
  if (empty(form.primary)) return { primary: wanted, additional: [...form.additional] };
  const blank = form.additional.findIndex(empty);
  if (blank >= 0)
    return {
      primary: form.primary,
      additional: form.additional.map((mapping, index) => (index === blank ? wanted : mapping)),
    };
  if (form.additional.length >= maxAdditional) return null;
  return { primary: form.primary, additional: [...form.additional, wanted] };
}
