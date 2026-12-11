import { z } from "zod";
import { musicBrainzTagComparisonSchema } from "@mediarr/contracts";
const count = z.number().int().nonnegative().safe();
const field = z.enum(["title", "trackNumber", "albumArtist"]);
const row = z.object({ trackId: z.uuid(), status: z.enum(["different", "match", "unknown"]), differentFields: z.array(field).max(3), filesInspected: count.max(100), filesTotal: count, incomplete: z.boolean() });
const pageSchema = z.object({ albumId: z.uuid(), editionId: z.uuid(), tracks: z.array(row).max(100), page: z.object({ offset: count.max(10000), limit: count.min(1).max(100), total: count, hasMore: z.boolean() }), inspectionBudget: z.object({ maxFiles: z.literal(100), inspectedFiles: count.max(100), incomplete: z.boolean() }) });
export type MusicTagComparisonRow = z.infer<typeof row>;
export function readMusicTagComparisonPage(value: unknown, albumId: string, editionId: string, offset: number) {
  const parsed = pageSchema.safeParse(value); if (!parsed.success) return null;
  const page = parsed.data;
  if (page.albumId !== albumId || page.editionId !== editionId || page.page.offset !== offset || page.page.limit !== 50 || page.tracks.length > page.page.limit || page.tracks.length > Math.max(0, page.page.total - offset) || page.page.hasMore && page.tracks.length === 0 ||
    page.page.hasMore !== (offset + page.tracks.length < page.page.total) || new Set(page.tracks.map(track => track.trackId)).size !== page.tracks.length) return null;
  if (page.tracks.some(track => track.filesInspected > track.filesTotal || new Set(track.differentFields).size !== track.differentFields.length ||
    track.incomplete !== (track.filesInspected < track.filesTotal) ||
    track.status !== "unknown" && (track.incomplete || track.filesTotal === 0 || track.filesInspected === 0) ||
    track.status === "different" && track.differentFields.length === 0 || track.status !== "different" && track.differentFields.length !== 0)) return null;
  if (page.tracks.reduce((sum, track) => sum + track.filesInspected, 0) !== page.inspectionBudget.inspectedFiles || page.tracks.some(track => track.incomplete) && !page.inspectionBudget.incomplete) return null;
  return page;
}
export function readMusicBrainzTags(value: unknown) {
  const parsed = musicBrainzTagComparisonSchema.safeParse(value); if (!parsed.success) return null;
  const comparison = parsed.data;
  if (comparison.fields.length !== 3 || new Set(comparison.fields.map(item => item.field)).size !== 3) return null;
  if (comparison.status === "recorded" && (comparison.reason !== null || !comparison.releaseMbid || !comparison.recordingMbid)) return null;
  if (comparison.status !== "recorded" && (comparison.reason === null || comparison.fields.some(item => item.status !== "unknown"))) return null;
  if (comparison.fields.some(item => item.status === "match" && (item.expected === null || item.current !== item.expected) ||
    item.status === "different" && (comparison.status !== "recorded" || item.expected === null || item.current === item.expected))) return null;
  return comparison;
}
