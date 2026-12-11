import { useEffect } from "react";

/**
 * MA108: the tab title names the page and, where a page reports one, how many items are active or
 * failed: "(3) Downloads · Mediarr". The page heading is read by the shell after each page change;
 * a page that has a count reports it with `useDocumentCount`. While the tab is hidden the title is
 * left alone, because OP123's background notices (lib/tab-title.ts) own it then.
 */
export const APP_NAME = "Mediarr";

export function composeDocumentTitle(heading: string | null, count: number, percent?: number | null): string {
  const name = heading?.replace(/\s+/g, " ").trim().slice(0, 80) || null;
  // OP043: a page that reports progress shows it next to the count: "(3 ↓ 42%) Downloads · Mediarr"
  const progress =
    percent != null && Number.isFinite(percent) ? ` ↓ ${Math.round(Math.min(100, Math.max(0, percent)))}%` : "";
  const prefix = Number.isFinite(count) && count > 0 ? `(${Math.floor(count)}${progress}) ` : "";
  return `${prefix}${name ? `${name} · ` : ""}${APP_NAME}`;
}

let heading: string | null = null;
let count = 0;
let percent: number | null = null;
let listening = false;

function apply(): void {
  if (typeof document === "undefined" || document.hidden) return;
  document.title = composeDocumentTitle(heading, count, percent);
}

function listen(): void {
  if (listening || typeof document === "undefined") return;
  listening = true;
  // After the background notice restored its own copy of the title.
  document.addEventListener("visibilitychange", () => window.setTimeout(apply, 0));
}

export function setDocumentHeading(next: string | null): void {
  listen();
  heading = next;
  apply();
}

export function setDocumentCount(next: number, nextPercent: number | null = null): void {
  listen();
  count = next;
  percent = nextPercent;
  apply();
}

/**
 * A page's own count of active or failed items for the tab title; null or 0 shows none.
 * `progress` (0–100) is the overall progress of that work, shown beside the count (OP043).
 */
export function useDocumentCount(value: number | null | undefined, progress: number | null = null): void {
  useEffect(() => {
    setDocumentCount(value ?? 0, progress);
    return () => setDocumentCount(0);
  }, [value, progress]);
}

/** OP043: the byte-weighted (else plain average) progress of the transfers that report one, 0–100. */
export function overallTransferPercent(
  rows: ReadonlyArray<{ progress: number | null; status: string; transfer?: { sizeBytes: number | null } | null | undefined }>
): number | null {
  const moving = rows.filter((row) => row.status === "downloading" && row.progress != null);
  if (moving.length === 0) return null;
  const sized = moving.filter((row) => (row.transfer?.sizeBytes ?? 0) > 0);
  if (sized.length === moving.length) {
    const total = sized.reduce((sum, row) => sum + row.transfer!.sizeBytes!, 0);
    return (sized.reduce((sum, row) => sum + row.progress! * row.transfer!.sizeBytes!, 0) / total) * 100;
  }
  return (moving.reduce((sum, row) => sum + row.progress!, 0) / moving.length) * 100;
}
