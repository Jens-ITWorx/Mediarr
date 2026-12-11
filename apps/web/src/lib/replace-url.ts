import { useCallback } from "react";
import { useRouter } from "@tanstack/react-router";

/**
 * Audit W17 — deep-linkable page state (filters, tabs, the inspected resource) used to be written
 * with `window.history.replaceState`, which the router never sees: its location (and every
 * `useSearch`/`useRouterState` reader, the shell's active-nav state included) stayed on the old
 * URL until the next real navigation. Replacing through the router's own history keeps both in
 * sync without serialising the query through the router's JSON search codec, so the URL text
 * stays exactly what the page wrote.
 */
export function useReplaceUrl(): (href: string | URL) => void {
  // Outside a RouterProvider (isolated component renders in tests) there is no router history to
  // keep in sync, so the plain History API is the honest fallback.
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | undefined;
  return useCallback(
    (href: string | URL) => {
      const url = typeof href === "string" ? new URL(href, window.location.href) : href;
      const next = `${url.pathname}${url.search}${url.hash}`;
      const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      if (next === current) return;
      if (router) router.history.replace(next);
      else window.history.replaceState(window.history.state, "", next);
    },
    [router]
  );
}
