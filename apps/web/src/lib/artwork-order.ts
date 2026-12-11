/**
 * VI105: artwork in the reader's language first, then artwork without text, then English, then the
 * rest; the provider's order is kept inside each band. VI106: artwork under 500 px wide is marked.
 */
const TEXTLESS = new Set(["", "xx", "zxx", "none"]);

function band(language: string | null | undefined, preferred: string): number {
  const code = (language ?? "").trim().toLowerCase().slice(0, 2);
  if (code === preferred) return 0;
  if (TEXTLESS.has((language ?? "").trim().toLowerCase())) return 1;
  if (code === "en") return 2;
  return 3;
}

export function orderArtworkByLanguage<T extends { language?: string | null | undefined }>(
  candidates: readonly T[],
  preferred: string
): T[] {
  const want = preferred.trim().toLowerCase().slice(0, 2);
  return candidates
    .map((candidate, index) => ({ candidate, index, band: band(candidate.language, want) }))
    .sort((a, b) => a.band - b.band || a.index - b.index)
    .map(({ candidate }) => candidate);
}

export function isLowResolution(width: number | null | undefined): boolean {
  return typeof width === "number" && Number.isFinite(width) && width > 0 && width < 500;
}
