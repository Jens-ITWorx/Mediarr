import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SeasonMissingSearch } from "../components/SeasonMissingSearch.js";
import { beforeEach, expect, it, vi } from "vitest";
import { api } from "./api.js";
import { wantedSearchPage, runWantedPage } from "./paged-wanted-search.js";

vi.mock("./api.js", () => ({ api: vi.fn() }));
const scope = ["admin-id", false] as const;
const issues = Array.from({ length: 51 }, (_, n) => ({
  resourceRef: `comic-issue:issue-${n + 1}`,
  title: `#${n + 1}`,
}));
const response = (deferred = false) => ({
  grabbed: false,
  perSlot: [{ slot: "default", result: {
    grabbed: false, grabId: null, reason: "no acceptable candidate", attemptId: "a", snapshotId: "s",
    ...(deferred ? { pendingUntil: "2099-01-01T10:00:00Z" } : {}),
  } }],
});
let qc: QueryClient;
beforeEach(() => {
  vi.mocked(api).mockReset().mockResolvedValue(response());
  qc = new QueryClient();
  qc.setQueryData(["session"], { user: { id: scope[0], role: "admin" } });
  qc.setQueryData(["operations-observe"], { observe: false });
});

it("reaches issues beyond the first 25 without resending the first page or starting the next", async () => {
  const list = [issues[0]!, ...issues];
  const second = wantedSearchPage(list, 1);
  expect(second).toMatchObject({ page: 1, total: 51, offset: 25 });
  expect(wantedSearchPage(list, 3).targets).toEqual([{ resourceRef: "comic-issue:issue-51", title: "#51" }]);
  const result = await runWantedPage(qc, scope, second.targets, () => true, vi.fn());
  expect(result).toMatchObject({ completed: 25, noMatch: 25, failed: 0 });
  expect(vi.mocked(api).mock.calls.map(([path, init]) => [path, init?.method, JSON.parse(String(init?.body))]))
    .toEqual(issues.slice(25, 50).map(issue => ["/search/acquire", "POST", { resourceRef: issue.resourceRef }]));
});

it("separates delayed and uncertain results and fences both against repeat dispatch", async () => {
  const targets = wantedSearchPage(issues.slice(0, 3), 0).targets;
  vi.mocked(api).mockResolvedValueOnce(response(true)).mockResolvedValueOnce({ grabbed: false });
  const run = () => runWantedPage(qc, scope, targets, () => true, vi.fn());
  expect(await run()).toMatchObject({ deferred: 1, failed: 1, noMatch: 1 });
  await run();
  expect(api).toHaveBeenCalledTimes(4);
  expect(api).toHaveBeenLastCalledWith("/search/acquire", {
    method: "POST", body: JSON.stringify({ resourceRef: "comic-issue:issue-3" }),
  });
});

it.each(["comic-issue", "episode"])("keeps all later %s targets reachable when earlier results leave Wanted", async domain => {
  const targets = issues.map((entry, n) => ({ ...entry, resourceRef: `${domain}:${n + 1}` }));
  const first = wantedSearchPage(targets, 0);
  const refreshed = targets.slice(17).reverse();
  const retained = wantedSearchPage(refreshed, 0, first.sequence);
  expect(retained.targets).toEqual(targets.slice(17, 25));
  const second = wantedSearchPage(refreshed, retained.next!, retained.sequence);
  expect(second.targets).toEqual(targets.slice(25, 50));
  const third = wantedSearchPage(targets.slice(50), second.page, second.sequence);
  expect(third.targets).toEqual(targets.slice(50));
  expect(third.previous).toBeUndefined();
  expect(third.next).toBeUndefined();
  for (const page of [first, second, third]) await runWantedPage(qc, scope, page.targets, () => true, vi.fn());
  expect(vi.mocked(api).mock.calls.map(([,init]) => JSON.parse(String(init?.body)).resourceRef))
    .toEqual(targets.map(target => target.resourceRef));
});

it("labels a long season with its actual batch count and disables it in Observe", () => {
  const source = {};
  qc.setQueryData(["series", "s1"], source);
  const render = () => renderToStaticMarkup(createElement(QueryClientProvider, { client: qc },
    createElement(SeasonMissingSearch, {
      seriesId: "s1", seasonNumber: 4, disabled: false, source,
      episodes: issues.map((row, i) => ({ identityId: row.resourceRef, episodeNumber: i + 1 })),
    })));
  const html = render();
  expect(html).toContain("Search missing (25)");
  expect(html).toContain("1–25 of 51");
  expect(html).toContain("Search the 25 missing episodes of season 4 one by one");
  expect(html).toMatch(/<button(?![^>]* disabled="")[^>]*>Search missing \(25\)<\/button>/);
  qc.setQueryData(["operations-observe"], { observe: true });
  expect(render()).toMatch(/<button[^>]* disabled=""[^>]*>Search missing \(25\)<\/button>/);
});

it.each(["stop", "observe", "role"])("keeps the first result and halts unsent issues on %s", async reason => {
  let active = true;
  const targets = wantedSearchPage(issues.slice(0, 3), 0).targets;
  const result = await runWantedPage(qc, scope, targets, () => active, () => {
    if (reason === "stop") active = false;
    if (reason === "observe") qc.setQueryData(["operations-observe"], { observe: true });
    if (reason === "role") qc.setQueryData(["session"], { user: { id: scope[0], role: "user" } });
  });
  expect(api).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({ completed: 1, noMatch: 1, remaining: targets.slice(1) });
});
