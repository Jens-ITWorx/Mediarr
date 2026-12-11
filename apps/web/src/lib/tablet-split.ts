import { useSyncExternalStore } from "react";

/**
 * MA081: on a tablet (768 to 1023 px wide) Downloads and Activity show the list on the left and the
 * chosen item's detail on the right, so the place in the list stays put while an item is open.
 * Narrower and wider screens keep the detail inline under its row. Exactly one copy of a detail is
 * ever rendered, decided by the current width.
 */
export const TABLET_SPLIT_QUERY = "(min-width: 768px) and (max-width: 1023px)";

export function useTabletSplit(): boolean {
  return useSyncExternalStore(
    (notify) => {
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => undefined;
      const query = window.matchMedia(TABLET_SPLIT_QUERY);
      query.addEventListener("change", notify);
      return () => query.removeEventListener("change", notify);
    },
    () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(TABLET_SPLIT_QUERY).matches,
    () => false
  );
}

/** Where a detail goes: beside the list on a tablet, under its row elsewhere, or nowhere. */
export function detailPlacement(split: boolean, selectedId: string | null, rowId: string): "inline" | "side" | "none" {
  if (selectedId !== rowId) return "none";
  return split ? "side" : "inline";
}

/** The selected row, only while it is still in the list (a vanished row closes the side pane). */
export function selectedRow<T extends { id: string }>(rows: readonly T[], selectedId: string | null): T | null {
  return selectedId === null ? null : (rows.find((row) => row.id === selectedId) ?? null);
}
