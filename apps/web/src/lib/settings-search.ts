export interface SettingsSearch {
  q?: string | undefined;
}

/**
 * URL contract for the global Settings directory. Keep the operator's typed query verbatim (including
 * a useful trailing space while composing multi-word searches), but bound it so a shared URL cannot
 * turn into unbounded application state. Whitespace-only and non-string values are omitted.
 */
export function parseSettingsSearch(raw: Record<string, unknown>): SettingsSearch {
  if (typeof raw.q !== "string") return {};
  const q = raw.q.slice(0, 160);
  return q.trim() ? { q } : {};
}
