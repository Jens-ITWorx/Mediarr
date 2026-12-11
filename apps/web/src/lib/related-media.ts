import { t } from "../i18n/messages.js";
export interface RelatedItem { ref: string; domain: string; title: string; route: string | null }
export interface MediaRelation { id: string; kind: string; label: string; item: RelatedItem }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const item = (value: unknown): value is RelatedItem => object(value) && text(value.ref) && text(value.domain) && text(value.title) &&
  (value.route === null || (typeof value.route === "string" && value.route.startsWith("/") && !value.route.startsWith("//") && !value.route.includes("\\")));
export function parseRelatedMedia(value: unknown): { relations: MediaRelation[] } {
  if (!object(value) || !Array.isArray(value.relations) || !value.relations.every(row => object(row) && text(row.id) && text(row.kind) && text(row.label) && item(row.item)) ||
      new Set(value.relations.map(row => row.id)).size !== value.relations.length) throw new Error(t("relatedMedia.invalidResponse"));
  return value as unknown as { relations: MediaRelation[] };
}
export function parseRelatedCandidates(value: unknown): { candidates: RelatedItem[] } {
  if (!object(value) || !Array.isArray(value.candidates) || !value.candidates.every(item) ||
      new Set(value.candidates.map(row => row.ref)).size !== value.candidates.length) throw new Error(t("relatedMedia.invalidResponse"));
  return value as unknown as { candidates: RelatedItem[] };
}

/** SN105: a link the library's own titles suggest; stored only when the operator confirms it. */
export interface RelationSuggestion { fromRef: string; toRef: string; kind: string; label: string; item: RelatedItem }
const KIND_IDS = new Set(["soundtrack", "adaptation", "sequel", "companion", "related", "music-video", "live-performance"]);

/** Suggestions for `ref`: each must involve `ref` on one side and a known kind, or the answer is refused. */
export function parseRelationSuggestions(value: unknown, ref: string): RelationSuggestion[] {
  if (!object(value) || !Array.isArray(value.suggestions)) throw new Error(t("relatedMedia.invalidResponse"));
  const rows = value.suggestions;
  if (!rows.every(row => object(row) && text(row.fromRef) && text(row.toRef) && text(row.label) && typeof row.kind === "string" && KIND_IDS.has(row.kind) && item(row.item) &&
      (row.fromRef === ref) !== (row.toRef === ref) && row.item.ref === (row.fromRef === ref ? row.toRef : row.fromRef)))
    throw new Error(t("relatedMedia.invalidResponse"));
  return rows as unknown as RelationSuggestion[];
}
