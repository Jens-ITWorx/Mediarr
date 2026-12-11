/**
 * OM093 — platform tabs for the Games library: "All" first, then platforms that hold games,
 * biggest first. The selected platform always keeps its tab, even when the title filter empties it.
 */
export interface PlatformTab {
  id: string;
  name: string;
  count?: number;
}

export function platformTabs(
  platforms: readonly { id: string; name: string; count?: number }[],
  selected: string
): PlatformTab[] {
  const counted = platforms.some((p) => p.count !== undefined);
  const total = counted ? platforms.reduce((sum, p) => sum + (p.count ?? 0), 0) : undefined;
  const shown = platforms
    .filter((p) => !counted || (p.count ?? 0) > 0 || p.id === selected)
    .sort((a, b) => (b.count ?? 0) - (a.count ?? 0) || a.name.localeCompare(b.name));
  return [{ id: "", name: "", ...(total !== undefined ? { count: total } : {}) }, ...shown];
}
