import type { ListOrder, ListSort } from "./library-list-search.js";

export type VideoLibraryJumpKind = "letter" | "decade";
export type LetterJumpToken = "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H" | "I" | "J" | "K" | "L" | "M" | "N" | "O" | "P" | "Q" | "R" | "S" | "T" | "U" | "V" | "W" | "X" | "Y" | "Z" | "0-9" | "other" | "unknown";
export type DecadeJumpToken = `${number}` | "other" | "unknown";
export type VideoLibraryJumpToken = LetterJumpToken | DecadeJumpToken;
export interface VideoLibraryJumpBucket { token: VideoLibraryJumpToken; count: number; firstOffset: number; targetId: string }
export interface VideoLibraryJumpIndexReady { state: "ready"; kind: VideoLibraryJumpKind; sort: "title" | "year"; order: ListOrder; total: number; buckets: VideoLibraryJumpBucket[]; complete: true }
export interface VideoLibraryJumpUnsupported { state: "unsupported"; sort: ListSort; order: ListOrder }
export type VideoLibraryJumpIndex = VideoLibraryJumpIndexReady | VideoLibraryJumpUnsupported;
export interface VideoLibraryJumpResult { state: "positioned" | "unavailable" | "unsupported"; kind: VideoLibraryJumpKind; token: VideoLibraryJumpToken; offset: number; firstOffset: number | null; targetId: string | null; count: number | null }
export interface VideoLibraryJumpSelection { kind: VideoLibraryJumpKind; token: VideoLibraryJumpToken }
export type VideoLibraryJumpUrlPatch = { jumpLetter?: string; jumpDecade?: string };
const safe = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const validToken = (kind: VideoLibraryJumpKind, token: unknown): token is VideoLibraryJumpToken =>
  typeof token === "string" && (kind === "letter" ? (token.length === 1 && LETTERS.includes(token)) || token === "0-9" || token === "other" || token === "unknown" : /^(18|19|20|21)\d0$/.test(token) && Number(token) <= 2190 || token === "other" || token === "unknown");

/** Safely parse either a raw router object or URLSearchParams. Duplicate values are ambiguous. */
export function parseVideoLibraryJump(raw: Record<string, unknown> | URLSearchParams): VideoLibraryJumpSelection | undefined {
  const entries = raw instanceof URLSearchParams ? (key: string) => raw.getAll(key) : (key: string) => Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined ? [raw[key]] : [];
  const letters = entries("jumpLetter"), decades = entries("jumpDecade");
  if (letters.length > 1 || decades.length > 1 || (letters.length && decades.length)) return undefined;
  if (letters.length === 1 && typeof letters[0] === "string") {
    const rawToken = letters[0];
    const token = rawToken === "other" || rawToken === "unknown" || rawToken === "0-9" ? rawToken : /^[a-z]$/i.test(rawToken) ? rawToken.toUpperCase() : rawToken;
    return validToken("letter", token) ? { kind: "letter", token } : undefined;
  }
  if (decades.length === 1 && typeof decades[0] === "string") return validToken("decade", decades[0]) ? { kind: "decade", token: decades[0] } : undefined;
  return undefined;
}

/** Hints belong only on the initial request: null means initial; numeric 0 is a continuation. */
export function appendInitialVideoLibraryJumpHint(params: URLSearchParams, selection: VideoLibraryJumpSelection | undefined, cursor: number | null): URLSearchParams {
  const out = new URLSearchParams(params);
  out.delete("jumpLetter"); out.delete("jumpDecade");
  if (cursor === null && selection && validToken(selection.kind, selection.token)) out.set(selection.kind === "letter" ? "jumpLetter" : "jumpDecade", selection.token);
  return out;
}
export function stripVideoLibraryJumpHints(params: URLSearchParams): URLSearchParams { const out = new URLSearchParams(params); out.delete("jumpLetter"); out.delete("jumpDecade"); return out; }
export function serializeVideoLibraryJump(selection: VideoLibraryJumpSelection | undefined): URLSearchParams {
  const out = new URLSearchParams();
  if (selection && validToken(selection.kind, selection.token)) out.set(selection.kind === "letter" ? "jumpLetter" : "jumpDecade", selection.token);
  return out;
}

function validBucket(bucket: unknown, kind: VideoLibraryJumpKind): bucket is VideoLibraryJumpBucket {
  if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) return false;
  const b = bucket as Record<string, unknown>;
  return validToken(kind, b.token) && safe(b.count) && b.count > 0 && safe(b.firstOffset) && typeof b.targetId === "string" && b.targetId.length > 0 && b.targetId.length <= 200;
}
/** Rejects incomplete, duplicate, inconsistent, or wrong-view server indexes. */
export function readVideoLibraryJumpIndex(value: unknown, expected: { sort: ListSort; order: ListOrder; filteredTotal: number }, expectedKind?: VideoLibraryJumpKind): VideoLibraryJumpIndex | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (v.state === "unsupported") return v.sort === expected.sort && v.order === expected.order ? { state: "unsupported", sort: expected.sort, order: expected.order } : undefined;
  if (v.state !== "ready" || (v.sort !== "title" && v.sort !== "year") || (v.order !== "asc" && v.order !== "desc") || (v.kind !== "letter" && v.kind !== "decade") || (expectedKind && v.kind !== expectedKind) || (v.kind === "letter" && expected.sort !== "title") || (v.kind === "decade" && expected.sort !== "year") || v.sort !== expected.sort || v.order !== expected.order || !safe(v.total) || v.total !== expected.filteredTotal || v.complete !== true || !Array.isArray(v.buckets) || v.buckets.length > 64) return undefined;
  const seen = new Set<string>(); let sum = 0; let prev = -1;
  for (const raw of v.buckets) {
    if (!validBucket(raw, v.kind) || seen.has(raw.token) || raw.firstOffset <= prev || raw.firstOffset >= v.total || raw.count > v.total - sum || raw.count > v.total - raw.firstOffset || (prev === -1 && raw.firstOffset !== 0)) return undefined;
    seen.add(raw.token); sum += raw.count; if (!Number.isSafeInteger(sum)) return undefined; prev = raw.firstOffset;
  }
  if (sum !== v.total || (v.total === 0) !== (v.buckets.length === 0)) return undefined;
  return { state: "ready", kind: v.kind, sort: v.sort, order: v.order, total: v.total, buckets: v.buckets as VideoLibraryJumpBucket[], complete: true };
}

/** Binds a response only to the exact view, hint and target page that produced it. */
export function bindVideoLibraryJump(index: VideoLibraryJumpIndex | undefined, expected: { selection: VideoLibraryJumpSelection; sort: ListSort; order: ListOrder; filteredTotal: number; limit: number; returnedOffset: number; returnedIds: readonly string[] }): VideoLibraryJumpResult {
  const { selection: s } = expected;
  if (!validToken(s.kind, s.token)) return { state: "unavailable", kind: s.kind, token: s.token, offset: 0, firstOffset: null, targetId: null, count: null };
  if (index?.state === "unsupported") return { state: "unsupported", kind: s.kind, token: s.token, offset: 0, firstOffset: null, targetId: null, count: null };
  if (!index || index.state !== "ready" || index.kind !== s.kind || !readVideoLibraryJumpIndex(index, { sort: expected.sort, order: expected.order, filteredTotal: expected.filteredTotal }, s.kind) || !safe(expected.limit) || expected.limit < 1 || !safe(expected.returnedOffset)) return { state: "unavailable", kind: s.kind, token: s.token, offset: 0, firstOffset: null, targetId: null, count: null };
  const b = index.buckets.find(x => x.token === s.token);
  if (!b) return { state: "unavailable", kind: s.kind, token: s.token, offset: 0, firstOffset: null, targetId: null, count: 0 };
  const offset = Math.floor(b.firstOffset / expected.limit) * expected.limit;
  const ids = expected.returnedIds;
  if (expected.returnedOffset !== offset || b.firstOffset < expected.returnedOffset || b.firstOffset >= expected.returnedOffset + expected.limit || ids[b.firstOffset - expected.returnedOffset] !== b.targetId) return { state: "unavailable", kind: s.kind, token: s.token, offset: 0, firstOffset: null, targetId: null, count: null };
  return { state: "positioned", kind: s.kind, token: s.token, offset, firstOffset: b.firstOffset, targetId: b.targetId, count: b.count };
}

export function enabledVideoLibraryJumpBuckets(index: VideoLibraryJumpIndexReady): VideoLibraryJumpBucket[] { return index.buckets.filter(b => b.count > 0); }
export function nextVideoLibraryJumpToken(tokens: readonly string[], current: string | undefined, key: "ArrowRight" | "ArrowLeft" | "ArrowUp" | "ArrowDown" | "Home" | "End" | "PageUp" | "PageDown"): string | undefined {
  if (!tokens.length) return undefined;
  if (key === "Home") return tokens[0]; if (key === "End") return tokens[tokens.length - 1];
  const i = Math.max(0, tokens.indexOf(current ?? "")); const step = key === "ArrowLeft" || key === "ArrowUp" || key === "PageUp" ? -1 : 1;
  return tokens[Math.max(0, Math.min(tokens.length - 1, i + step * (key.startsWith("Page") ? 5 : 1)))];
}
export function videoLibraryJumpTokenAtPointer(position: number, min: number, max: number, tokens: readonly string[]): string | undefined {
  if (!tokens.length || !Number.isFinite(position) || !Number.isFinite(min) || !Number.isFinite(max) || max <= min) return undefined;
  const fraction = Math.max(0, Math.min(1, (position - min) / (max - min)));
  return tokens[Math.min(tokens.length - 1, Math.floor(fraction * tokens.length))];
}
export function videoLibraryJumpPointerSelection(token: string | undefined, phase: "move" | "end" | "cancel", pending: string | undefined): string | undefined { return phase === "cancel" ? undefined : token ?? pending; }
export function videoLibraryJumpResetPatch(changed: "filter" | "sort"): { jumpLetter: undefined; jumpDecade: undefined } { void changed; return { jumpLetter: undefined, jumpDecade: undefined }; }
