import { importReviewItem } from "./workbench-import-review.js";

/**
 * OP092 + OP096: which analyzer proposals are certain enough for one click, and which episodes of a
 * season folder start checked. Pure, so the rule is testable and the page never guesses.
 *
 * Neither verdict authorises anything on its own: every accepted item still goes through the
 * existing reviewed plan (POST /workbench/plans) and plan execution, which re-verify identity,
 * ownership and conflicts server-side behind the effect guard.
 */

export interface WorkbenchCandidateEvidence {
  filePath: string;
  fileName: string;
  sizeBytes: number;
  status: "matched" | "review" | "unsupported";
  confidence: number;
  reason: string | null;
  match: {
    domain: string;
    title: string;
    evidence: { signal: string; detail: string }[];
    fields?: Record<string, unknown>;
  } | null;
  alternatives: { domain: string; title: string; confidence: number }[];
  ownership: {
    classification: string;
    torrentOwned: boolean;
    owners: { ownerKind: string; ownerRef: string }[];
  } | null;
  importStrategy: "hardlink" | "copy" | "move" | "register";
  destinationPreview: string | null;
  representationTarget: string | null;
  identityRevision?: string | null;
}

/** The analyzer's own "high" confidence tier (see confidence-level.ts). */
export const CERTAIN_CONFIDENCE = 0.85;
/** Any other identity at or above the analyzer's review floor is a competing proposal. */
export const COMPETING_CONFIDENCE = 0.45;
/** Below the "medium" tier an importable episode still starts unchecked. */
export const DEFAULT_CHECK_CONFIDENCE = 0.6;
/**
 * Ownership classes for a source that is not yet a library file. A library-owned source would make
 * the import a re-home of an existing library file, which always deserves a reviewed plan.
 */
const NEW_SOURCE_OWNERSHIP = new Set(["torrent-only", "cross-seeded", "orphan-data"]);

export type CertainReason =
  | { kind: "confidence"; percent: number }
  | { kind: "single" }
  | { kind: "ownership"; classification: string; preserveSource: boolean }
  | { kind: "target"; path: string }
  | { kind: "evidence"; signal: string; detail: string };

export type CertainBlocker =
  | "override"
  | "notImportable"
  | "notMatched"
  | "lowConfidence"
  | "warning"
  | "competing"
  | "ownership"
  | "episodeIncomplete";

export type CertainVerdict =
  | { certain: true; title: string; reasons: CertainReason[] }
  | { certain: false; blocker: CertainBlocker };

function reviewItemFor(candidate: WorkbenchCandidateEvidence) {
  return importReviewItem({
    ...candidate,
    domain: candidate.match?.domain ?? null,
    targetPath: candidate.destinationPreview,
    strategy: candidate.importStrategy,
  });
}

function competing(candidate: WorkbenchCandidateEvidence): boolean {
  return candidate.alternatives.some(
    (alternative) =>
      Number.isFinite(alternative.confidence) && alternative.confidence >= COMPETING_CONFIDENCE
  );
}

function episodeComplete(fields: Record<string, unknown> | undefined): boolean {
  if (!fields) return false;
  const season = fields.season;
  const episodes = fields.episodes;
  const hasEpisode =
    (Array.isArray(episodes) && episodes.some((value) => Number.isInteger(value))) ||
    (typeof fields.airDate === "string" && fields.airDate.length > 0);
  return (Number.isInteger(season) || typeof fields.airDate === "string") && hasEpisode;
}

/**
 * OP092 — a proposal is certain only when ALL of these hold:
 * - the operator has not overridden the target (an override is its own reviewed choice);
 * - the existing plan gate accepts it (measured size, explicit ownership evidence, a target);
 * - the analyzer marked it matched, with no warning or repair annotation;
 * - its confidence is in the high tier (>= 0.85);
 * - no other identity reaches the review floor (>= 0.45): exactly one proposal;
 * - the source is not already a library file (torrent-only, cross-seeded or orphan data);
 * - an episode names its season and episode (or air date).
 * Everything else keeps the normal review flow.
 */
export function certainMatch(
  candidate: WorkbenchCandidateEvidence,
  options: { overridden?: boolean } = {}
): CertainVerdict {
  if (options.overridden) return { certain: false, blocker: "override" };
  const item = reviewItemFor(candidate);
  if (!item || !candidate.match || !candidate.ownership)
    return { certain: false, blocker: "notImportable" };
  if (candidate.status !== "matched") return { certain: false, blocker: "notMatched" };
  if (candidate.reason) return { certain: false, blocker: "warning" };
  if (!Number.isFinite(candidate.confidence) || candidate.confidence < CERTAIN_CONFIDENCE)
    return { certain: false, blocker: "lowConfidence" };
  if (competing(candidate)) return { certain: false, blocker: "competing" };
  if (!NEW_SOURCE_OWNERSHIP.has(candidate.ownership.classification))
    return { certain: false, blocker: "ownership" };
  if (candidate.match.domain === "episode" && !episodeComplete(candidate.match.fields))
    return { certain: false, blocker: "episodeIncomplete" };

  const reasons: CertainReason[] = [
    { kind: "confidence", percent: Math.round(candidate.confidence * 100) },
    { kind: "single" },
    {
      kind: "ownership",
      classification: candidate.ownership.classification,
      preserveSource: item.preserveSource,
    },
    { kind: "target", path: item.targetPath },
    ...candidate.match.evidence
      .slice(0, 3)
      .map((row) => ({ kind: "evidence" as const, signal: row.signal, detail: row.detail })),
  ];
  const label = candidate.match.domain === "episode" ? episodeLabel(candidate.match.fields) : null;
  return {
    certain: true,
    title: label ? `${candidate.match.title} · ${label}` : candidate.match.title,
    reasons,
  };
}

// -- OP096: season folder ---------------------------------------------------

export type SeasonRowState = "certain" | "matched" | "ambiguous" | "blocked";

export interface SeasonRow {
  filePath: string;
  fileName: string;
  episodeLabel: string | null;
  targetPath: string | null;
  state: SeasonRowState;
  /** A blocked row cannot be part of a plan at all; it needs review in the workbench first. */
  selectable: boolean;
  defaultChecked: boolean;
}

export interface SeasonGroup {
  series: string;
  season: number;
  rows: SeasonRow[];
}

const normalise = (title: string) =>
  title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

function episodeNumbers(fields: Record<string, unknown> | undefined): number[] {
  const episodes = fields?.episodes;
  return Array.isArray(episodes)
    ? episodes.filter((value): value is number => Number.isInteger(value))
    : [];
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

export function episodeLabel(fields: Record<string, unknown> | undefined): string | null {
  if (!fields) return null;
  const episodes = episodeNumbers(fields);
  if (Number.isInteger(fields.season) && episodes.length > 0)
    return `S${pad(fields.season as number)}${episodes.map((episode) => `E${pad(episode)}`).join("-")}`;
  if (typeof fields.airDate === "string" && fields.airDate) return fields.airDate;
  return null;
}

/**
 * A folder maps to one season when at least two matched episode candidates share one series title
 * and one season number, and no candidate matched a different kind of media. Unsupported files
 * (nfo, samples the analyzer refused) are left out; review items stay in the list as blocked rows.
 *
 * `importable` must answer whether the page can build a plan item for the row right now (it knows
 * about target overrides); the default selection is never wider than that.
 */
export function seasonGroup<T extends WorkbenchCandidateEvidence>(
  candidates: readonly T[],
  importable: (candidate: T) => boolean,
  overridden: (candidate: T) => boolean = () => false
): SeasonGroup | null {
  const relevant = candidates.filter((candidate) => candidate.status !== "unsupported");
  const matched = relevant.filter((candidate) => candidate.status === "matched" && candidate.match);
  if (matched.some((candidate) => candidate.match!.domain !== "episode")) return null;
  if (matched.length < 2) return null;
  const first = matched[0]!.match!;
  const series = normalise(first.title);
  const season = first.fields?.season;
  if (!series || !Number.isInteger(season)) return null;
  if (
    matched.some(
      (candidate) =>
        normalise(candidate.match!.title) !== series || candidate.match!.fields?.season !== season
    )
  )
    return null;

  const rows = relevant.map((candidate): SeasonRow => {
    const selectable = importable(candidate);
    let state: SeasonRowState;
    if (!selectable) state = "blocked";
    else if (
      candidate.status !== "matched" ||
      candidate.match?.domain !== "episode" ||
      candidate.reason !== null ||
      competing(candidate) ||
      !Number.isFinite(candidate.confidence) ||
      candidate.confidence < DEFAULT_CHECK_CONFIDENCE ||
      episodeNumbers(candidate.match.fields).length === 0
    )
      state = "ambiguous";
    else if (certainMatch(candidate, { overridden: overridden(candidate) }).certain)
      state = "certain";
    else state = "matched";
    return {
      filePath: candidate.filePath,
      fileName: candidate.fileName,
      episodeLabel:
        candidate.match?.domain === "episode" ? episodeLabel(candidate.match.fields) : null,
      targetPath: candidate.destinationPreview,
      state,
      selectable,
      defaultChecked: state === "certain" || state === "matched",
    };
  });
  const byPath = new Map(relevant.map((candidate) => [candidate.filePath, candidate]));
  const order = (row: SeasonRow) =>
    episodeNumbers(byPath.get(row.filePath)?.match?.fields)[0] ?? Number.MAX_SAFE_INTEGER;
  rows.sort((a, b) => order(a) - order(b) || a.fileName.localeCompare(b.fileName));
  return { series: first.title, season: season as number, rows };
}

export function defaultSeasonSelection(group: SeasonGroup | null): Set<string> {
  return new Set(group?.rows.filter((row) => row.defaultChecked).map((row) => row.filePath) ?? []);
}

/**
 * What the season button submits: only selectable rows the operator kept checked. Execution may
 * follow the reviewed plan straight away only when every chosen episode is certain; with any other
 * row chosen the plan stops at the review sheet.
 */
export function seasonSubmission(
  group: SeasonGroup,
  checked: ReadonlySet<string>
): { paths: Set<string>; ambiguous: number; executeWhenClean: boolean } {
  const chosen = group.rows.filter((row) => row.selectable && checked.has(row.filePath));
  return {
    paths: new Set(chosen.map((row) => row.filePath)),
    ambiguous: chosen.filter((row) => row.state === "ambiguous").length,
    executeWhenClean: chosen.length > 0 && chosen.every((row) => row.state === "certain"),
  };
}
