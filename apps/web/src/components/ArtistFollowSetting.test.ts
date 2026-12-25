import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type * as ReactQuery from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { ArtistFollowSetting } from "./ArtistFollowSetting.js";
import { t } from "../i18n/messages.js";

const result = vi.hoisted(() => ({ baseline: "unavailable", previousGeneration: "old" }));
vi.mock("@tanstack/react-query", async (original) => ({
  ...await original<typeof ReactQuery>(),
  useMutation: () => ({ data: result }),
}));

function render(followed: boolean, linked: boolean, generation = "old", role = "admin") {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  qc.setQueryData(["session"], { user: { id: "operator", role }, features: { adult: false } });
  qc.setQueryData(["artist-catalog-status", "artist"], { followed, current: { id: generation } });
  return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc },
    createElement(ArtistFollowSetting, { artistId: "artist", linked })));
}

it("allows stopping a broken artist follow without enabling new unlinked follows", () => {
  expect(render(true, false)).toMatch(/<input[^>]*checked/);
  expect(render(true, false)).not.toMatch(/<input[^>]*disabled/);
  expect(render(false, false)).toMatch(/<input[^>]*disabled/);
  expect(render(true, false, "old", "user")).toMatch(/<input[^>]*disabled/);
});

it("explains an unavailable baseline until a new catalog scan replaces it", () => {
  expect(render(true, true)).toContain(t("artistFollow.baselineUnavailable"));
  expect(render(true, true, "new")).not.toContain(t("artistFollow.baselineUnavailable"));
  expect(render(false, true)).not.toContain(t("artistFollow.baselineUnavailable"));
});
