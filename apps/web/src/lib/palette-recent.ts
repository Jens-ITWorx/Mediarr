/**
 * SN051: recent palette searches, kept per account (never per device alone) and clearable.
 * A missing or malformed actor keeps nothing, so a shared browser never shows another person's searches.
 */
export const PALETTE_RECENT_LIMIT = 5;

export function paletteRecentKey(actor: unknown): string | null {
  return typeof actor === "string" && actor.length > 0 && actor.trim() === actor ? `mediarr:palette-recent:${actor}` : null;
}

/** Newest first, case-insensitively deduplicated, bounded. Blank queries are not remembered. */
export function rememberPaletteQuery(list: readonly string[], query: string, limit = PALETTE_RECENT_LIMIT): string[] {
  const value = query.trim().slice(0, 200);
  if (!value) return [...list];
  return [value, ...list.filter((item) => item.toLowerCase() !== value.toLowerCase())].slice(0, limit);
}

/** Parses a stored list; anything that is not a list of short strings reads as empty. */
export function parsePaletteRecent(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0 && item.length <= 200).slice(0, PALETTE_RECENT_LIMIT);
  } catch {
    return [];
  }
}

export function loadPaletteRecent(actor: unknown): string[] {
  const key = paletteRecentKey(actor);
  if (!key) return [];
  try {
    return parsePaletteRecent(window.localStorage.getItem(key));
  } catch {
    return [];
  }
}

export function savePaletteRecent(actor: unknown, list: readonly string[]): void {
  const key = paletteRecentKey(actor);
  if (!key) return;
  try {
    if (list.length) window.localStorage.setItem(key, JSON.stringify(list));
    else window.localStorage.removeItem(key);
  } catch {
    /* storage unavailable: recent searches simply are not kept */
  }
}
