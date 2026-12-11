export interface GameScreenshot { thumbnailUrl: string; fullUrl: string }
const ownArtwork = /^\/api\/v1\/artwork\/search\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
/** No remote image URL, credentials, markup or unbounded legacy payload enters the gallery. */
export function readGameScreenshots(value: unknown): GameScreenshot[] {
  if (!Array.isArray(value) || value.length > 20) return [];
  const result: GameScreenshot[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    if (typeof raw.thumbnailUrl !== "string" || typeof raw.fullUrl !== "string" || !ownArtwork.test(raw.thumbnailUrl) || !ownArtwork.test(raw.fullUrl)) continue;
    if (!result.some(x => x.fullUrl === raw.fullUrl)) result.push({ thumbnailUrl: raw.thumbnailUrl, fullUrl: raw.fullUrl });
  }
  return result;
}
