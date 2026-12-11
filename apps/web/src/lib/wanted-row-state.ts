/** Wanted rows that are already on their way (FS118/FS119). */
export interface WantedRowLike {
  resourceRef: string | null;
  activeTransfer?: { status: string; progress: number | null } | null;
}

const QUEUED = { status: "sent", progress: null } as const;

/**
 * The transfer a row should show instead of its missing reason: the server's active grab, or a
 * grab started from this page that the next refresh has not caught up with yet.
 */
export function wantedRowTransfer(
  row: WantedRowLike,
  grabbedHere: ReadonlySet<string>
): { status: string; progress: number | null } | null {
  if (row.activeTransfer) return row.activeTransfer;
  if (row.resourceRef && grabbedHere.has(row.resourceRef)) return QUEUED;
  return null;
}

/** The next row after `current` that has a search target, or null at the end of the page. */
export function nextWantedRef(refs: readonly (string | null)[], current: string): string | null {
  const index = refs.indexOf(current);
  if (index < 0) return null;
  return refs.slice(index + 1).find((ref): ref is string => Boolean(ref)) ?? null;
}

/** Move keyboard focus to the next row's first visible control so a list can be worked through. */
export function focusNextWantedRow(refs: readonly (string | null)[], current: string): void {
  const next = nextWantedRef(refs, current);
  if (!next || typeof document === "undefined") return;
  const rows = document.querySelectorAll<HTMLElement>(`[data-wanted-ref="${CSS.escape(next)}"]`);
  for (const row of rows) {
    if (row.getClientRects().length === 0) continue;
    const control = Array.from(
      row.querySelectorAll<HTMLElement>("button:not([disabled]), a[href]")
    ).find((element) => element.getClientRects().length > 0);
    control?.focus();
    return;
  }
}
