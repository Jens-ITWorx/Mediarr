import { recentFormatTestRequestSchema, recentFormatTestResponseSchema, type RecentFormatTestResponse } from "@mediarr/contracts";
export type RecentFormatRequest = ReturnType<typeof recentFormatTestRequestSchema.parse>;
export interface RecentFormatDraft { draftId: string; name: string; formatId: string | null; formatUpdatedAt: string | null; editorVersion: number | null; spec: unknown; mediaDomains: readonly string[] | null }
/** Stable JSON comparison, preserving array order and rejecting non-finite/unserializable draft facts. */
export function stableRecentFormatJson(value: unknown, seen = new Set<object>()): string | null {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : null;
  if (typeof value !== "object" || seen.has(value)) return null;
  seen.add(value);
  try {
    if (Array.isArray(value)) { const parts = value.map(item => stableRecentFormatJson(item, seen)); return parts.some(item => item === null) ? null : `[${parts.join(",")}]`; }
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return null;
    const parts: string[] = [];
    for (const key of Object.keys(value).sort()) {
      const item = (value as Record<string, unknown>)[key]; if (item === undefined) continue;
      const encoded = stableRecentFormatJson(item, seen); if (encoded === null) return null;
      parts.push(`${JSON.stringify(key)}:${encoded}`);
    }
    return `{${parts.join(",")}}`;
  } finally { seen.delete(value); }
}
export function recentFormatDraftKey(draft: RecentFormatDraft): string | null { return stableRecentFormatJson(draft); }
export function prepareRecentFormatRequest(draft: RecentFormatDraft, requestId: string): RecentFormatRequest | null {
  if (recentFormatDraftKey(draft) === null || stableRecentFormatJson(draft.spec) === null) return null;
  const parsed = recentFormatTestRequestSchema.safeParse({ requestId, formatId: draft.formatId, formatUpdatedAt: draft.formatUpdatedAt, spec: draft.spec, mediaDomains: draft.mediaDomains });
  return parsed.success ? parsed.data : null;
}
export function readRecentFormatTest(value: unknown, request: RecentFormatRequest): RecentFormatTestResponse | null {
  const parsed = recentFormatTestResponseSchema.safeParse(value); if (!parsed.success) return null;
  const result = parsed.data;
  if (result.requestId !== request.requestId || result.formatId !== request.formatId || result.formatUpdatedAt !== request.formatUpdatedAt || stableRecentFormatJson(result.spec) !== stableRecentFormatJson(request.spec) || stableRecentFormatJson(result.mediaDomains) !== stableRecentFormatJson(request.mediaDomains)) return null;
  if (result.provenance.unreadableSnapshots > result.provenance.snapshotsExamined || (result.provenance.historyComplete && result.provenance.unreadableSnapshots !== 0)) return null;
  const c = result.counts;
  if (c.evaluated !== c.canonicalMatched + c.canonicalNotMatched + c.invalid || c.evaluated > c.uniqueCandidates - c.outOfScope || c.uniqueCandidates + c.duplicateObservations !== c.observationsScanned || c.matched + c.notMatched + c.unknown + c.invalid + c.outOfScope !== c.uniqueCandidates || c.insufficientHistory !== (c.observationsScanned < 500)) return null;
  const groups = [[result.examples.matched, c.matched], [result.examples.notMatched, c.notMatched], [result.examples.unknown, c.unknown], [result.examples.invalid, c.invalid]] as const;
  if (groups.some(([examples, count]) => examples.length > Math.min(5, count))) return null;
  if (result.examples.matched.some(example => example.canonicalMatched !== true || example.canonicalValid !== true || !example.evidenceComplete || example.unknownReason !== null) ||
    result.examples.notMatched.some(example => example.canonicalMatched !== false || example.canonicalValid !== true || !example.evidenceComplete || example.unknownReason !== null) ||
    result.examples.unknown.some(example => example.evidenceComplete || example.unknownReason === null || (example.canonicalValid === null ? example.canonicalMatched !== null : example.canonicalValid !== true || typeof example.canonicalMatched !== "boolean")) ||
    result.examples.invalid.some(example => example.canonicalMatched !== false || example.canonicalValid !== false || example.evidenceComplete)) return null;
  const ids = groups.flatMap(([examples]) => examples.map(example => example.id));
  return new Set(ids).size === ids.length ? result : null;
}
