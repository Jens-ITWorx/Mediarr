/**
 * OP051 — keep a live list still while the operator reads it. While the pointer or keyboard focus
 * is inside the list, rows stay in the order of the moment reading began: rows that are still
 * reported get their fresh values in place, new rows wait, and rows that disappeared stay where
 * they were (with their last known values) until the operator asks for the changes. The count says
 * how many rows were added, removed or moved, so the button can read "6 changes".
 */
export interface FrozenView<T> {
  shown: T[];
  /** rows added, removed or moved since the order was frozen */
  changes: number;
}

export function frozenOrder<T extends { id: string }>(snapshot: readonly T[] | null, current: readonly T[]): FrozenView<T> {
  if (!snapshot) return { shown: [...current], changes: 0 };
  const fresh = new Map(current.map((row) => [row.id, row]));
  const before = new Set(snapshot.map((row) => row.id));
  const added = current.filter((row) => !before.has(row.id)).length;
  const removed = snapshot.filter((row) => !fresh.has(row.id)).length;
  const keptBefore = snapshot.filter((row) => fresh.has(row.id)).map((row) => row.id);
  const keptNow = current.filter((row) => before.has(row.id)).map((row) => row.id);
  const moved = keptBefore.filter((id, index) => keptNow[index] !== id).length;
  return {
    shown: snapshot.map((row) => fresh.get(row.id) ?? row),
    changes: added + removed + moved,
  };
}
