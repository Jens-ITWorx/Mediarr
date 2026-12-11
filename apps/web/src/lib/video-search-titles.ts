import { videoTitleAliasCreateReceiptSchema, videoTitleAliasCreateSchema, videoTitleAliasesSnapshotSchema, type VideoTitleAliasesSnapshot } from "@mediarr/contracts";
import { t } from "../i18n/messages.js";

export type VideoSearchTitlesTarget = { kind: "movie" | "series"; id: string };
export type VideoSearchTitlesFlow = { operationId: string; stage: "pending" | "uncertain" } | null;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function readVideoSearchTitlesTarget(value: unknown): VideoSearchTitlesTarget | null {
  if (!value || typeof value !== "object") return null;
  const target = value as { kind?: unknown; id?: unknown };
  return (target.kind === "movie" || target.kind === "series") && typeof target.id === "string" && uuid.test(target.id) ? { kind: target.kind, id: target.id } : null;
}
export function readVideoSearchTitles(value: unknown, target: VideoSearchTitlesTarget): VideoTitleAliasesSnapshot {
  const parsed = videoTitleAliasesSnapshotSchema.safeParse(value);
  if (!parsed.success || parsed.data.kind !== target.kind || parsed.data.id !== target.id) throw new Error(t("videoSearchTitles.invalidEvidence"));
  return parsed.data;
}
export function videoSearchTitleRequest(snapshot: VideoTitleAliasesSnapshot, title: string) {
  const parsed = videoTitleAliasCreateSchema.safeParse({ expectedRevision: snapshot.revision, title });
  if (!parsed.success) throw new Error(t("videoSearchTitles.invalidTitle"));
  const folded = parsed.data.title.toLowerCase();
  if (snapshot.hasMore || snapshot.aliases.length >= 20) throw new Error(t("videoSearchTitles.capacity"));
  if (snapshot.canonicalTitle.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase() === folded || snapshot.aliases.some(alias => alias.title.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase() === folded))
    throw new Error(t("videoSearchTitles.duplicate"));
  return parsed.data;
}
export function readVideoSearchTitleReceipt(value: unknown, target: VideoSearchTitlesTarget, request: { title: string; expectedRevision: string }, reviewed: VideoTitleAliasesSnapshot) {
  const parsed = videoTitleAliasCreateReceiptSchema.safeParse(value);
  if (!parsed.success) throw new Error(t("videoSearchTitles.invalidEvidence"));
  const snapshot = readVideoSearchTitles(parsed.data.snapshot, target), added = snapshot.aliases.find(alias => alias.id === parsed.data.addedAliasId);
  const before = readVideoSearchTitles(reviewed, target);
  if (before.revision !== request.expectedRevision || before.hasMore || snapshot.revision === request.expectedRevision ||
    snapshot.canonicalTitle !== before.canonicalTitle || snapshot.hasMore || snapshot.aliases.length !== before.aliases.length + 1 ||
    before.aliases.some(alias => alias.id === parsed.data.addedAliasId || !snapshot.aliases.some(next => JSON.stringify(next) === JSON.stringify(alias))) ||
    added?.title !== request.title || added.type !== "aka" || added.language !== null || added.region !== null) throw new Error(t("videoSearchTitles.invalidEvidence"));
  return parsed.data;
}
/** Settle only an existing operation, including after navigation or actor replacement. Never recreate a purge. */
export function settleVideoSearchTitlesFlow(previous: VideoSearchTitlesFlow | undefined, operationId: string, next: VideoSearchTitlesFlow): VideoSearchTitlesFlow | undefined {
  return previous?.operationId === operationId ? next : previous;
}
