import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AdultPage } from "../pages/AdultPage.js";
import { ActivityPage } from "../pages/ActivityPage.js";
import { MovieAvailabilityControl } from "./MovieAvailabilityControl.js";
import { QualitySizeHistogram } from "./QualitySizeInsight.js";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => createElement("span", null, children),
  useRouter: () => undefined,
}));
let client: QueryClient;
beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } });
  client.setQueryData(["session"], { user: { id: "admin", role: "admin" }, features: { adult: true } });
  client.setQueryData(["operations-observe"], { observe: false });
  vi.stubGlobal("window", { location: { search: "", pathname: "/activity", href: "https://mediarr.example/activity" } });
});
afterEach(() => { client.clear(); vi.unstubAllGlobals(); });
function render(node: ReactNode) {
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, node));
}

it("labels the size scale and only the configured quality limits", () => {
  const html = render(createElement(QualitySizeHistogram, {
    quality: "WEBDL-1080p", summary: { files: 2, gib: [4, 8], mibPerMinute: [30, 60], withoutDuration: 0, sampled: false },
    unit: "GiB", min: 4, max: null,
  }));
  expect(html).toContain(">100 GiB<");
  expect(html).toContain("Minimum (4 GiB)");
  expect(html).not.toContain("Maximum (");
});
it.each([AdultPage, ActivityPage])("connects the selected tab to its panel with one tab stop (%s)", (Page: ComponentType) => {
  const html = render(createElement(Page));
  const tabs = html.match(/<button[^>]*role="tab"[^>]*>/g) ?? [];
  expect(tabs.length).toBeGreaterThan(1);
  expect(tabs.filter((tab) => tab.includes('tabindex="0"'))).toHaveLength(1);
  const selected = tabs.find((tab) => tab.includes('aria-selected="true"'))!;
  const panel = /aria-controls="([^"]+)"/.exec(selected)![1];
  const tabId = /\bid="([^"]+)"/.exec(selected)![1];
  expect(html).toContain(`id="${panel}" role="tabpanel" aria-labelledby="${tabId}"`);
  expect(tabs.every((tab) => tab.includes("data-roving"))).toBe(true);
});

it("makes the checked movie-availability radio the only group tab stop", () => {
  const html = render(createElement(MovieAvailabilityControl, { movieId: "movie", availability: { minimumAvailability: "in_cinemas", available: true, availableFrom: null, reason: "fixture" } }));
  const radios = html.match(/<button[^>]*role="radio"[^>]*>/g) ?? [];
  expect(radios).toHaveLength(3);
  expect(radios.filter((radio) => radio.includes('tabindex="0"'))).toHaveLength(1);
  expect(radios.find((radio) => radio.includes('aria-checked="true"'))).toContain('tabindex="0"');
  expect(radios.every((radio) => radio.includes("data-roving"))).toBe(true);
});
