import { z } from "zod";
const count = z.number().int().nonnegative().safe(), row = z.number().int().min(2).max(1001), rating = z.number().int().min(1).max(10).nullable();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value);
const entry = z.object({ movieId: z.uuid(), rows: z.array(row).min(1).max(1000), title: z.string().min(1).max(500), year: z.number().int().min(1800).max(2199), sourceKey: z.string().regex(/^\/film\/[a-z0-9-]+\/$/), ratingHalfStars: rating, watchedDate: day.nullable(), previousRating: rating, previousWatchedDate: day.nullable() });
const schema = z.object({ previewToken: z.uuid(), expiresAt: z.iso.datetime(), totalRows: count.max(1000), scope: z.literal("household-presentation"), matches: z.array(entry).max(1000), unresolved: z.array(z.object({ row, title: z.string().min(1).max(500), year: z.number().int().min(1800).max(2199), reason: z.enum(["unmatched", "ambiguous", "conflicting-entries"]) })).max(1000) });
export type LetterboxdPreview = z.infer<typeof schema>;
export type LetterboxdReview = Omit<LetterboxdPreview, "previewToken">;
export type LetterboxdKind = "diary" | "watched" | "ratings";
export function validLetterboxdFile(file: Pick<File, "name" | "size"> | null): boolean { return file !== null && file.size > 0 && file.size <= 2 * 1024 * 1024 && /\.csv$/i.test(file.name) && !/watchlist/i.test(file.name); }
export async function letterboxdCsv(file: File): Promise<string> {
  if (!validLetterboxdFile(file)) throw new Error();
  return new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
}
export function readLetterboxdPreview(input: unknown, now = Date.now()): LetterboxdPreview | null {
  const parsed = schema.safeParse(input); if (!parsed.success) return null;
  const p = parsed.data, rows = [...p.matches.flatMap(match => match.rows), ...p.unresolved.map(item => item.row)];
  if (Date.parse(p.expiresAt) <= now || Date.parse(p.expiresAt) > now + 605_000 || new Set(p.matches.map(match => match.movieId)).size !== p.matches.length || rows.length !== p.totalRows || new Set(rows).size !== rows.length || rows.some(value => value > p.totalRows + 1)) return null;
  return p;
}
export function letterboxdSelection(review: LetterboxdReview, selected: ReadonlySet<string>): string[] | null {
  const allowed = new Set(review.matches.map(match => match.movieId));
  return selected.size > 0 && [...selected].every(id => allowed.has(id)) ? [...selected] : null;
}
export function isLetterboxdApplied(input: unknown, expected: number): input is { imported: number; scope: "household-presentation" } { const parsed = z.object({ imported: count, scope: z.literal("household-presentation") }).safeParse(input); return parsed.success && parsed.data.imported === expected; }
export const letterboxdDiarySchema = z.object({ rating: z.number().min(0.5).max(5).multipleOf(0.5).nullable(), watchedDate: day.nullable(), importedAt: z.iso.datetime(), scope: z.literal("household-presentation") });
