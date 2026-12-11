/**
 * OM069: variant covers of one issue ("12", "12A", "12B", "12 Variant", "12.var2") are folded
 * into one row. Only single-letter suffixes and explicit variant/cover words count; longer
 * suffixes such as "23.AU" (a tie-in numbering) stay separate issues.
 */
const VARIANT = /^(-?\d+(?:[.,]\d+)?|[½¼¾⅓])\s*[.\-_ ]?\s*(?:[A-Za-z]|(?:var(?:iant)?|cover|cvr)\s*[A-Za-z0-9]{0,3})$/i;

export function variantBase(identifier: string): string | null {
  const match = VARIANT.exec(identifier.trim());
  return match ? match[1]!.replace(",", ".") : null;
}

export function foldComicVariants<T extends { issueIdentifier: string; issueKind: string; fileAssetId: string | null }>(
  issues: readonly T[]
): { issue: T; variants: T[] }[] {
  const keyOf = (issue: T) => {
    if (issue.issueKind !== "numbered" && issue.issueKind) return null;
    const trimmed = issue.issueIdentifier.trim();
    return variantBase(trimmed) ?? (/^-?\d+(?:[.,]\d+)?$/.test(trimmed) ? trimmed.replace(",", ".") : null);
  };
  const groups = new Map<string, T[]>();
  for (const issue of issues) {
    const key = keyOf(issue);
    if (key === null) continue;
    groups.set(key, [...(groups.get(key) ?? []), issue]);
  }
  const placed = new Set<T>();
  const rows: { issue: T; variants: T[] }[] = [];
  for (const issue of issues) {
    if (placed.has(issue)) continue;
    const key = keyOf(issue);
    const members = key === null ? [issue] : groups.get(key)!;
    if (members.length === 1 || !members.some((member) => variantBase(member.issueIdentifier) !== null)) {
      // Several identical plain numbers are real duplicates, not variants: keep them visible.
      placed.add(issue);
      rows.push({ issue, variants: [] });
      continue;
    }
    // The plain number leads; otherwise the first variant that has a file; otherwise the first.
    const primary =
      members.find((member) => variantBase(member.issueIdentifier) === null) ??
      members.find((member) => member.fileAssetId) ??
      members[0]!;
    const rest = members.filter((member) => member !== primary);
    if (members.filter((member) => variantBase(member.issueIdentifier) === null).length > 1) {
      placed.add(issue);
      rows.push({ issue, variants: [] });
      continue;
    }
    for (const member of members) placed.add(member);
    rows.push({ issue: primary, variants: rest });
  }
  return rows;
}
