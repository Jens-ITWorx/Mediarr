export type SizeOrder = "default" | "asc" | "desc";

export function compareSizes(
  a: number | null | undefined,
  b: number | null | undefined,
  order: "asc" | "desc"
): number {
  const knownA = typeof a === "number" && Number.isFinite(a) && a >= 0;
  const knownB = typeof b === "number" && Number.isFinite(b) && b >= 0;
  if (!knownA || !knownB) return knownA ? -1 : knownB ? 1 : 0;
  return order === "asc" ? a - b : b - a;
}

/** Only use with complete collections; paged API results must be sorted at the server. */
export function sortBySize<T>(
  rows: readonly T[],
  order: SizeOrder,
  size: (row: T) => number | null | undefined,
  identity: (row: T, index: number) => string
): T[] {
  if (order === "default") return [...rows];
  return rows
    .map((row, index) => ({ row, key: identity(row, index) }))
    .sort((a, b) => compareSizes(size(a.row), size(b.row), order) || a.key.localeCompare(b.key))
    .map(({ row }) => row);
}
