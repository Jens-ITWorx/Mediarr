import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { expect, it } from "vitest";
import { formatDateTime } from "../lib/format.js";
import { RecordedComicCreators } from "./ComicCreators.js";
import type { ComicCreatorDetail } from "../lib/comic-creators.js";
const key = "a".repeat(64);
const data: ComicCreatorDetail = {
  issueId: "11111111-1111-4111-8111-111111111111",
  fileAssetId: null,
  state: "known",
  credits: [
    {
      labelKey: key,
      label: "A, <B>",
      role: "writer",
      sources: [
        {
          kind: "comicvine",
          reference: "4000-123",
          sourceRevision: "b".repeat(64),
          observedAt: "2026-11-16T12:00:00Z",
          fileAssetId: null,
        },
      ],
    },
  ],
  sources: [
    { kind: "comicinfo", state: "not-observed" },
    { kind: "comicvine", state: "known" },
  ],
  limitations: [
    "literal-label-match-no-person-identity",
    "recorded-source-not-live-filesystem",
    "observed-issues-only",
  ],
};
async function render(value: ComicCreatorDetail) {
  const root = createRootRoute(),
    route = createRoute({ getParentRoute: () => root, path: "/comics" }),
    router = createRouter({
      routeTree: root.addChildren([route]),
      history: createMemoryHistory({ initialEntries: ["/comics"] }),
    });
  await router.load();
  return renderToStaticMarkup(
    createElement(
      RouterContextProvider,
      { router, children: createElement(RecordedComicCreators, { data: value }) }
    )
  );
}
it("renders the literal as a single escaped router filter with source attribution and recorded time", async () => {
  const html = await render(data);
  expect(html).toContain("A, &lt;B&gt;");
  expect(html).not.toContain("<B>");
  expect(html).toContain(`creator=${key}`);
  expect(html).toContain("role=writer");
  expect(html).toContain('href="https://comicvine.gamespot.com/"');
  expect(html).toContain('rel="noopener noreferrer"');
  expect(html).toContain(formatDateTime("2026-11-16T12:00:00Z"));
  expect(html).toContain("not a person identity");
  expect(html).not.toContain("4000-123");
});
it("shows unknown observations without a creator-filter link", async () => {
  const html = await render({
    ...data,
    state: "unknown",
    credits: [],
    sources: [
      { kind: "comicinfo", state: "stale" },
      { kind: "comicvine", state: "not-observed" },
    ],
  });
  expect(html).toContain("No current creator credit can be confirmed");
  expect(html).toContain("source changed");
  expect(html).not.toContain("creator=");
});
