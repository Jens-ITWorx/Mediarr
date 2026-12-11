/** A rank group is indivisible during ordering. Invalid membership is never repaired by dragging. */
export function qualityGroupSignature(groups: readonly (readonly string[])[] | null): string | null {
  if (!Array.isArray(groups) || groups.length === 0) return null;
  const seen = new Set<string>();
  for (const group of groups) {
    if (!Array.isArray(group) || group.length === 0) return null;
    for (const quality of group) {
      if (typeof quality !== "string" || !quality.trim() || seen.has(quality)) return null;
      seen.add(quality);
    }
  }
  return JSON.stringify(groups);
}

export function moveQualityGroupTo(
  groups: readonly (readonly string[])[], from: number, to: number
): string[][] | null {
  if (!qualityGroupSignature(groups) || !Number.isInteger(from) || !Number.isInteger(to) ||
      from < 0 || to < 0 || from >= groups.length || to >= groups.length) return null;
  const next = groups.map(group => [...group]);
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}

/** Equivalent members share a rank; preserve the current member or choose its first allowed peer. */
export function qualityCutoffForGroup(
  groups: readonly (readonly string[])[], index: number, allowed: readonly string[], current: string
): string | null {
  if (!qualityGroupSignature(groups) || !Number.isInteger(index) || index < 0 || index >= groups.length)
    return null;
  const group = groups[index]!;
  if (group.includes(current) && allowed.includes(current)) return current;
  return group.find(quality => allowed.includes(quality)) ?? null;
}
