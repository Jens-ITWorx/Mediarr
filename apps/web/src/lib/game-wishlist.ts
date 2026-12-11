export interface WishlistPlatform { id: string; name: string; registered: boolean }
export interface WishlistCandidate { reviewToken: string; providerId: number; title: string; platforms: { id: number; name: string }[]; info: { releaseDate: string | null; summary?: string | null } }
export interface WishlistPage { games: { id: string; title: string; platformId: string; platform: string; providerId: string; monitored: boolean; releaseDate: string | null }[]; offset: number; limit: number; hasMore: boolean; acquisitionSupported: false }
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
export const gameWishlistId = (value: unknown): value is string => typeof value === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
const date = (value: unknown) => value === null || typeof value === "string" && Number.isFinite(Date.parse(value));
export function readWishlistPlatforms(value: unknown): WishlistPlatform[] | null {
  if (!record(value) || !Array.isArray(value.platforms) || value.platforms.length > 1000 || !value.platforms.every(row => record(row) && typeof row.id === "string" && row.id.length > 0 && row.id.length <= 200 && typeof row.name === "string" && typeof row.registered === "boolean")) return null;
  return value.platforms as WishlistPlatform[];
}
export function readWishlistCandidates(value: unknown): WishlistCandidate[] | null {
  if (!record(value) || !Array.isArray(value.candidates) || value.candidates.length > 20 || !value.candidates.every(row => record(row) && gameWishlistId(row.reviewToken) && Number.isSafeInteger(row.providerId) && Number(row.providerId) > 0 && typeof row.title === "string" && record(row.info) && date(row.info.releaseDate ?? null) && Array.isArray(row.platforms) && row.platforms.length <= 100 && row.platforms.every(p => record(p) && Number.isInteger(p.id) && typeof p.name === "string"))) return null;
  return value.candidates.map(row => ({ reviewToken: row.reviewToken, providerId: row.providerId, title: row.title, platforms: row.platforms, info: { releaseDate: row.info.releaseDate ?? null, summary: typeof row.info.summary === "string" ? row.info.summary : null } }));
}
export function readWishlistPage(value: unknown): WishlistPage | null {
  if (!record(value) || value.acquisitionSupported !== false || !Array.isArray(value.games) || value.games.length > 100 || !Number.isSafeInteger(value.offset) || Number(value.offset) < 0 || !Number.isSafeInteger(value.limit) || Number(value.limit) < 1 || Number(value.limit) > 100 || typeof value.hasMore !== "boolean" || !value.games.every(row => record(row) && gameWishlistId(row.id) && typeof row.title === "string" && typeof row.platformId === "string" && typeof row.platform === "string" && typeof row.providerId === "string" && typeof row.monitored === "boolean" && date(row.releaseDate))) return null;
  return value as unknown as WishlistPage;
}
