import { runWantedBulkSearch, MAX_BULK_SEARCH, type WantedBulkResult, type WantedSearchTarget } from "./wanted-bulk-search.js";

export interface ComicArcSummary { id: string; name: string; publisher: string | null; members: number }
export interface ComicArcMember {
  position: number;
  seriesTitle: string;
  issueIdentifier: string;
  seriesId: string | null;
  issueId: string | null;
  state: "owned" | "wanted" | "not_followed" | "not_in_library" | "ambiguous" | "needs_review";
}
export interface ComicArc { id: string; name: string; members: ComicArcMember[] }
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, max: number): value is string => typeof value === "string" && !!value.trim() && value.length <= max;
const id = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

export function parseComicArc(value: unknown, expectedId: string): ComicArc | null {
  if (!record(value) || !id(value.id) || value.id !== expectedId || !text(value.name, 200) || !Array.isArray(value.members) || value.members.length > 500) return null;
  const members: ComicArcMember[] = [];
  for (const [position, member] of value.members.entries()) {
    if (!record(member) || member.position !== position || !text(member.seriesTitle, 300) || !text(member.issueIdentifier, 40) ||
      !(member.seriesId === null || id(member.seriesId)) || !(member.issueId === null || id(member.issueId)) ||
      typeof member.state !== "string" || !["owned", "wanted", "not_followed", "not_in_library", "ambiguous", "needs_review"].includes(member.state)) return null;
    const state = member.state as ComicArcMember["state"];
    if ((["owned", "wanted", "not_followed", "needs_review"].includes(state) && (!member.seriesId || !member.issueId)) ||
      (["not_in_library", "ambiguous"].includes(state) && member.issueId !== null)) return null;
    members.push({ position, seriesTitle: member.seriesTitle, issueIdentifier: member.issueIdentifier,
      seriesId: member.seriesId, issueId: member.issueId, state });
  }
  return { id: value.id, name: value.name, members };
}

export function parseComicArcList(value: unknown): ComicArcSummary[] | null {
  if (!record(value) || !Array.isArray(value.arcs)) return null;
  const rows: ComicArcSummary[] = [];
  const seen = new Set<string>();
  for (const row of value.arcs) {
    if (!record(row) || !id(row.id) || seen.has(row.id) || !text(row.name, 200) ||
      !(row.publisher === null || typeof row.publisher === "string") ||
      typeof row.members !== "number" || !Number.isInteger(row.members) || row.members < 0 || row.members > 500) return null;
    seen.add(row.id);
    rows.push({ id: row.id, name: row.name, publisher: row.publisher, members: row.members });
  }
  return rows;
}

export function comicArcSignature(arc: ComicArc): string {
  return JSON.stringify([arc.id, arc.name, arc.members.map(member => [member.position, member.seriesTitle, member.issueIdentifier, member.seriesId, member.issueId])]);
}

/** A matched title is insufficient: only a uniquely resolved followed issue can be searched. */
export function comicArcSearchTargets(arc: ComicArc): WantedSearchTarget[] {
  return [...new Map(arc.members.filter(member => member.state === "wanted" && member.issueId && member.seriesId)
    .map(member => [`comic-issue:${member.issueId}`, { resourceRef: `comic-issue:${member.issueId}`, title: `${member.seriesTitle} #${member.issueIdentifier}` }])).values()];
}

export interface ComicArcSearchReview { signature: string; targets: WantedSearchTarget[] }
export function reviewComicArcSearch(arc: ComicArc, excluded: ReadonlySet<string>): ComicArcSearchReview {
  return { signature: comicArcSignature(arc), targets: comicArcSearchTargets(arc).filter(target => !excluded.has(target.resourceRef)).slice(0, MAX_BULK_SEARCH) };
}

/** Read/check before each request; Stop never aborts a POST already handed to the server. */
export async function runComicArcSearch(
  review: ComicArcSearchReview,
  read: () => Promise<ComicArc>,
  send: (target: WantedSearchTarget) => Promise<unknown>,
  canContinue: () => boolean,
  onProgress: (result: WantedBulkResult) => void
): Promise<{ result: WantedBulkResult; changed: boolean }> {
  const targets = [...new Map(review.targets.map(target => [target.resourceRef, target])).values()].slice(0, MAX_BULK_SEARCH);
  const result: WantedBulkResult = { requested: targets.length, completed: 0, grabbed: 0, noMatch: 0, deferred: 0, failed: 0,
    failures: [], outcomes: [], retryable: [], remaining: targets };
  let changed = false;
  for (const target of targets) {
    if (!canContinue()) break;
    let current: ComicArc;
    try { current = await read(); } catch { changed = true; break; }
    if (!canContinue()) break;
    if (comicArcSignature(current) !== review.signature || !comicArcSearchTargets(current).some(item => item.resourceRef === target.resourceRef)) {
      changed = true;
      break;
    }
    const item = await runWantedBulkSearch([target], send, canContinue);
    if (!item.completed) break;
    result.completed += item.completed;
    result.grabbed += item.grabbed;
    result.noMatch += item.noMatch;
    result.deferred += item.deferred;
    result.failed += item.failed;
    result.failures.push(...item.failures);
    result.outcomes.push(...item.outcomes);
    result.retryable.push(...item.retryable);
    result.remaining = targets.slice(result.completed);
    onProgress({ ...result, outcomes: [...result.outcomes], failures: [...result.failures], remaining: [...result.remaining], retryable: [...result.retryable] });
  }
  return { result, changed };
}
