import { useLayoutEffect, useRef, type ReactNode } from "react";
import { Link, useRouterState } from "@tanstack/react-router";

export interface WorkspaceTab {
  id: string;
  label: string;
  /** Deep links into this tab, so existing `#hash` links keep landing on the right content. */
  anchors?: readonly string[];
}

/**
 * Splits one route into focused parts. Every panel stays mounted, so running work, drafts and
 * queries survive switching; only one is shown, which keeps long operator pages scannable.
 */
export function useWorkspaceTab(tabs: readonly WorkspaceTab[], initial?: string): string {
  const hash = useRouterState({ select: (state) => state.location.hash }).replace(/^#/, "");
  return tabs.find((tab) => tab.id === hash || tab.anchors?.includes(hash))?.id ?? initial ?? tabs[0]!.id;
}

/**
 * MA073: how far a tab row must scroll so the active tab is fully in view (0 when it already is).
 * Positions are relative to the row's scrolled content.
 */
export function scrollToRevealTab(
  row: { scrollLeft: number; clientWidth: number },
  tab: { offsetLeft: number; offsetWidth: number }
): number {
  const start = tab.offsetLeft;
  const end = tab.offsetLeft + tab.offsetWidth;
  if (start < row.scrollLeft) return start;
  if (end > row.scrollLeft + row.clientWidth) return end - row.clientWidth;
  return row.scrollLeft;
}

export function WorkspaceTabBar({
  tabs,
  active,
  label,
}: {
  tabs: readonly WorkspaceTab[];
  active: string;
  label: string;
}) {
  const rowRef = useRef<HTMLUListElement>(null);
  // MA073: a row that scrolls fades at its edge, and the active tab is scrolled into view.
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    const update = () => {
      row.toggleAttribute("data-overflowing", row.scrollWidth > row.clientWidth + 1);
      const tab = row.querySelector<HTMLElement>('[aria-current="page"]')?.parentElement;
      if (tab) row.scrollLeft = scrollToRevealTab(row, { offsetLeft: tab.offsetLeft - row.offsetLeft, offsetWidth: tab.offsetWidth });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(row);
    return () => observer.disconnect();
  }, [active]);
  return (
    <nav aria-label={label} className="mt-3 border-b border-rule">
      <ul
        ref={rowRef}
        className="-mb-px flex gap-1 overflow-x-auto data-[overflowing]:pr-6 data-[overflowing]:[mask-image:linear-gradient(to_right,#000_calc(100%_-_1.5rem),transparent)]"
      >
        {tabs.map((tab) => (
          <li key={tab.id} className="shrink-0">
            <Link
              to="."
              search={true}
              hash={tab.id}
              aria-current={active === tab.id ? "page" : undefined}
              className={`flex min-h-11 items-center whitespace-nowrap border-b-2 px-3 py-2 text-ui focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-info ${
                active === tab.id
                  ? "border-accent font-medium text-ink"
                  : "border-transparent text-ink-2 hover:text-ink"
              }`}
            >
              {tab.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function WorkspacePanel({
  id,
  active,
  children,
}: {
  id: string;
  active: string;
  children: ReactNode;
}) {
  return (
    <div data-workspace-panel={id} hidden={active !== id} className="min-w-0">
      {children}
    </div>
  );
}
