import { useEffect, useState } from "react";
import { useRouterState } from "@tanstack/react-router";

/** A page change that resolves faster than this shows no bar at all (no flicker on cached pages). */
export const ROUTE_BAR_DELAY_MS = 150;

/**
 * MA110: a thin line along the top edge while the next page (its code chunk) is still loading, so a
 * tap on a slow connection visibly did something. Decorative: the page's own heading announces the
 * arrival. With reduced motion the line stands still.
 */
export function RouteLoadingBar() {
  const pending = useRouterState({ select: (state) => state.status === "pending" });
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!pending) {
      setVisible(false);
      return;
    }
    const timer = window.setTimeout(() => setVisible(true), ROUTE_BAR_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [pending]);
  if (!visible) return null;
  return (
    <div aria-hidden="true" className="pointer-events-none fixed inset-x-0 top-0 z-[90] h-0.5 overflow-hidden">
      <div className="route-loading-line h-full w-1/3 bg-accent motion-reduce:w-full" />
    </div>
  );
}
