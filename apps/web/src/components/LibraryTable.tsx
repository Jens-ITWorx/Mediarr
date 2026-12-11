import { leanPosterSrc } from "../lib/poster-srcset.js";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { t } from "../i18n/messages.js";
import { UiIcon } from "./UiIcon.js";

/** Copy each column heading onto its cells, so a row read as a card still names every value. */
function labelCells(table: HTMLTableElement) {
  const headings = Array.from(table.tHead?.rows[0]?.cells ?? []).map((cell) => {
    // An icon is a ligature: its text is the icon's name ("unfold_more"), which is not a label.
    const copy = cell.cloneNode(true) as HTMLElement;
    for (const hidden of Array.from(copy.querySelectorAll('[aria-hidden="true"]'))) hidden.remove();
    return copy.textContent?.trim() ?? "";
  });
  for (const body of Array.from(table.tBodies)) {
    for (const row of Array.from(body.rows)) {
      Array.from(row.cells).forEach((cell, index) => {
        const label = headings[index] ?? "";
        if (label) cell.dataset.label = label;
        else delete cell.dataset.label;
      });
    }
  }
}

/**
 * The one table every library uses. The header stays under the app bar while the page scrolls, and
 * below 600 px each row becomes a card that repeats its column names, instead of scrolling sideways.
 * Pass `thead` and `tbody` as children; headings with a sort use `SortHeader`.
 */
export function LibraryTable({ minWidth, children }: { minWidth: number; children: ReactNode }) {
  const ref = useRef<HTMLTableElement>(null);
  useLayoutEffect(() => {
    const table = ref.current;
    if (!table) return;
    labelCells(table);
    // Rows arrive with paging and filtering after the first render.
    const observer = new MutationObserver(() => labelCells(table));
    observer.observe(table, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, []);
  return (
    <div className="library-table-scroll">
      <table
        ref={ref}
        data-library-table=""
        style={{ ["--library-table-min" as string]: `${minWidth}px` }}
        className="w-full border-collapse text-ui"
      >
        {children}
      </table>
    </div>
  );
}

/**
 * FS017: a 24 px poster before a row's title, so a long table is scanned by picture as well as by
 * name. Decorative (the title beside it names the row); a missing poster leaves a quiet frame.
 */
export function RowPoster({ url }: { url: string | null | undefined }) {
  return url ? (
    <img
      src={leanPosterSrc(url) ?? url}
      alt=""
      loading="lazy"
      decoding="async"
      width={24}
      height={36}
      className="h-9 w-6 shrink-0 rounded-poster bg-interactive object-cover"
    />
  ) : (
    <span aria-hidden="true" className="h-9 w-6 shrink-0 rounded-poster bg-interactive" />
  );
}

export type SortDirection = "asc" | "desc";

/**
 * A column heading that sorts. It says its state to assistive technology through `aria-sort`, and
 * the button names what a press will do.
 */
export function SortHeader({
  label,
  active,
  direction,
  onSort,
  align = "left",
  className = "",
}: {
  label: string;
  /** Whether the list is sorted by this column right now. */
  active: boolean;
  direction: SortDirection;
  /** Called with the direction the list should take next. */
  onSort: (direction: SortDirection) => void;
  align?: "left" | "right";
  className?: string;
}) {
  const next: SortDirection = active && direction === "asc" ? "desc" : active ? "asc" : direction;
  return (
    <th
      scope="col"
      aria-sort={active ? (direction === "asc" ? "ascending" : "descending") : "none"}
      className={`py-1 font-medium ${align === "right" ? "text-right" : ""} ${className}`}
    >
      <button
        type="button"
        data-sort-header=""
        onClick={() => onSort(next)}
        aria-label={t(next === "asc" ? "library.table.sortAsc" : "library.table.sortDesc", { label })}
        className={`inline-flex min-h-8 items-center gap-0.5 rounded-control uppercase tracking-label hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent ${align === "right" ? "flex-row-reverse" : ""} ${active ? "text-ink" : ""}`}
      >
        {label}
        <UiIcon
          name={active ? (direction === "asc" ? "arrow_upward" : "arrow_downward") : "unfold_more"}
          className={`text-meta ${active ? "" : "opacity-40"}`}
        />
      </button>
    </th>
  );
}
