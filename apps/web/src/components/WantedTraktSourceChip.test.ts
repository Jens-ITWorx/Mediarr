import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createRootRoute,
  createRoute,
  createRouter,
  createMemoryHistory,
  RouterContextProvider,
} from "@tanstack/react-router";
import { expect, it } from "vitest";
import { WantedTraktSourceChip } from "./WantedTraktSourceChip.js";
const sourceId = "11111111-1111-4111-8111-111111111111";
it("gives viewers and operators a source label without a privileged management link", () => {
  const html = renderToStaticMarkup(
    createElement(WantedTraktSourceChip, {
      sources: [{ kind: "trakt-watchlist", sourceId }],
      admin: false,
    })
  );
  expect(html).toContain("Trakt watchlist");
  expect(html).not.toContain("href=");
  expect(html).not.toContain(sourceId);
});
it("links an administrator to the actual existing import-list row anchor", async () => {
  const root = createRootRoute(),
    route = createRoute({ getParentRoute: () => root, path: "/import-lists" }),
    router = createRouter({
      routeTree: root.addChildren([route]),
      history: createMemoryHistory({ initialEntries: ["/import-lists"] }),
    });
  await router.load();
  const html = renderToStaticMarkup(
    createElement(RouterContextProvider, {
      router,
      children: createElement(WantedTraktSourceChip, {
        sources: [{ kind: "trakt-watchlist", sourceId }],
        admin: true,
      }),
    })
  );
  expect(html).toContain(`/import-lists#list-${sourceId}`);
  expect(html).toContain("Manage the recorded Trakt watchlist source");
});
