import { useState } from "react";

/**
 * Column sets (master TODO 325): which optional columns a library table shows, per page and per
 * browser. The HIDDEN columns are stored, so a column added later appears by default. Required
 * columns are always shown; unknown stored ids are ignored. An `offByDefault` column stays hidden
 * until someone makes a choice on this browser.
 */
export interface ColumnDefinition {
  id: string;
  label: string;
  required?: boolean;
  offByDefault?: boolean;
}

export function readColumnSet(key: string, columns: readonly ColumnDefinition[]): Set<string> {
  const visible = new Set(columns.map((column) => column.id));
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    const hidden =
      stored && typeof stored === "object" && Array.isArray((stored as { hidden?: unknown }).hidden)
        ? ((stored as { hidden: unknown[] }).hidden as unknown[])
        : columns.filter((column) => column.offByDefault).map((column) => column.id);
    for (const id of hidden) {
      const column = columns.find((candidate) => candidate.id === id);
      if (column && !column.required) visible.delete(column.id);
    }
  } catch {
    /* blocked or malformed storage: show every column */
  }
  return visible;
}

export function useColumnSet(
  key: string,
  columns: readonly ColumnDefinition[]
): [Set<string>, (id: string, visible: boolean) => void] {
  const [visible, setVisible] = useState(() => readColumnSet(key, columns));
  const toggle = (id: string, show: boolean) => {
    const column = columns.find((candidate) => candidate.id === id);
    if (!column || column.required) return;
    setVisible((current) => {
      const next = new Set(current);
      if (show) next.add(id);
      else next.delete(id);
      try {
        const hidden = columns.filter((candidate) => !next.has(candidate.id)).map((c) => c.id);
        localStorage.setItem(key, JSON.stringify({ hidden }));
      } catch {
        /* private mode — the choice lasts for this page load */
      }
      return next;
    });
  };
  return [visible, toggle];
}
