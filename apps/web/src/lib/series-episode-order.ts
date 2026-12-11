import { z } from "zod";
const number = z.number().int().nonnegative().safe();
const providerId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const position = z.object({ season: number.nullable(), episode: number, absolute: number.nullable() });
const selected = z.object({ kind: z.enum(["aired", "dvd", "absolute"]), providerOrderId: providerId.nullable() });
const schema = z.object({
  revision: z.string().regex(/^[a-f0-9]{64}$/), selected,
  status: z.enum(["default", "selected", "needs_review"]),
  counts: z.object({ episodes: number.max(5000), mapped: number.max(5000), changed: number.max(5000), unmapped: number.max(5000) }),
  examples: z.array(z.object({ episodeId: z.uuid(), providerEpisodeId: z.string().regex(/^[1-9]\d*$/).max(32).nullable(), from: position, to: position })).max(20),
  reviewReasons: z.array(z.string().min(1).max(200)).max(100),
});
export type SeriesOrderView = z.infer<typeof schema>;
function consistent(view: SeriesOrderView): boolean {
  const counts = view.counts;
  if (counts.mapped + counts.unmapped !== counts.episodes || counts.changed > counts.mapped || view.examples.length > counts.mapped || new Set(view.examples.map(row => row.episodeId)).size !== view.examples.length) return false;
  if ((view.selected.kind === "aired") !== (view.selected.providerOrderId === null)) return false;
  return view.examples.every(row => view.selected.kind === "absolute"
    ? row.to.season === null && row.to.absolute === row.to.episode && row.to.episode > 0
    : row.to.season !== null && (view.selected.kind !== "dvd" || row.to.absolute === null));
}
export function readSeriesEpisodeOrder(value: unknown): SeriesOrderView | null {
  const parsed = schema.safeParse(value); return parsed.success && consistent(parsed.data) ? parsed.data : null;
}
const optionsSchema = z.object({ provider: z.literal("tmdb"), options: z.array(z.object({ kind: z.enum(["dvd", "absolute"]), providerOrderId: providerId, name: z.string().trim().min(1).max(300), episodeCount: number.max(5000), groupCount: number.max(1000) })).max(200) });
export function readSeriesEpisodeOrderOptions(value: unknown) {
  const parsed = optionsSchema.safeParse(value);
  return parsed.success && new Set(parsed.data.options.map(row => row.providerOrderId)).size === parsed.data.options.length ? parsed.data : null;
}
const previewSchema = schema.extend({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/), previewToken: z.uuid(), canApply: z.boolean(), expiresAt: z.iso.datetime() });
export function readSeriesEpisodeOrderPreview(value: unknown, expected: SeriesOrderView["selected"], now = Date.now()) {
  const parsed = previewSchema.safeParse(value); if (!parsed.success) return null;
  const preview = parsed.data;
  return consistent(preview) && preview.revision === preview.expectedRevision &&
    preview.selected.kind === expected.kind && preview.selected.providerOrderId === expected.providerOrderId &&
    preview.canApply === (preview.reviewReasons.length === 0) && Date.parse(preview.expiresAt) > now &&
    preview.canApply === (preview.status !== "needs_review") &&
    (!preview.canApply || preview.selected.kind === "aired" || preview.counts.episodes > 0 && preview.counts.unmapped === 0) &&
    Date.parse(preview.expiresAt) <= now + 10 * 60_000 + 5000 ? preview : null;
}
export function readSelectedEpisodeOrder(value: unknown) {
  const parsed = position.extend({ kind: z.enum(["dvd", "absolute"]) }).safeParse(value);
  if (!parsed.success) return null;
  const row = parsed.data;
  return row.episode > 0 && (row.kind === "absolute" ? row.season === null && row.absolute === row.episode : row.season !== null && row.absolute === null) ? row : null;
}
