import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { DelayProfilePanel, delayProfileChanges } from "./DelayProfilePanel.js";
import { delayProfileAppliesTo } from "../lib/delay-scope.js";

describe("delay-profile controls", () => {
  it("preserves zero waits and zero bypass separately from no bypass, validates bounds", () => {
    const draft = {
      id: "p",
      revision: "r",
      name: " Global ",
      preferredProtocol: "either" as const,
      torrent: "0",
      usenet: "60",
      bypass: "",
      bypassHighest: false,
      domains: [] as string[],
      tags: [] as number[],
    };
    expect(delayProfileChanges(draft)).toEqual({
      name: "Global",
      preferredProtocol: "either",
      torrentDelayMinutes: 0,
      usenetDelayMinutes: 60,
      bypassAboveFormatScore: null,
      bypassIfHighestQuality: false,
      mediaDomains: null,
      tagIds: null,
      expectedRevision: "r",
    });
    expect(delayProfileChanges({ ...draft, bypassHighest: true }).bypassIfHighestQuality).toBe(true);
    // ST040: scope is sent sorted and de-duplicated; empty means everywhere
    expect(
      delayProfileChanges({ ...draft, domains: ["series", "movie", "movie"], tags: [9, 2] })
    ).toMatchObject({ mediaDomains: ["movie", "series"], tagIds: [2, 9] });
    expect(delayProfileChanges({ ...draft, bypass: "0" }).bypassAboveFormatScore).toBe(0);
    expect(() => delayProfileChanges({ ...draft, torrent: "" })).toThrow("whole number");
    expect(() => delayProfileChanges({ ...draft, usenet: "10081" })).toThrow("10080");
  });
  it("shows active scope and preserves Observe restrictions", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["session"], { user: { role: "admin" } });
    client.setQueryData(["operations-observe"], { observe: true });
    client.setQueryData(["delay-profiles"], {
      activeProfileId: "p",
      revision: "r",
      profiles: [
        {
          id: "p",
          name: "Global",
          preferredProtocol: "either",
          torrentDelayMinutes: 30,
          usenetDelayMinutes: 0,
          bypassAboveFormatScore: null,
        },
      ],
    });
    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, { client }, createElement(DelayProfilePanel))
    );
    expect(html).toContain("Active globally:");
    expect(html).toContain("Observe mode permits inspection");
    expect(html).toContain("does not disable a download protocol");
    expect(html).toContain("Save delay profile");
    expect(html).toMatch(/<fieldset disabled/);
    // An older server without scope fields reads as "applies everywhere" (the default).
    expect(html).toContain("Which profile applies to what");
    expect(html).toContain("Default: everything no other profile claims");
    expect(html).toContain("This is the default profile and applies everywhere");
  });

  it("summarises scoped profiles and shows labelled domain and tag choices", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["session"], { user: { role: "admin" } });
    client.setQueryData(["operations-observe"], { observe: false });
    client.setQueryData(["delay-profile-tags"], {
      tags: [{ id: 7, label: "4K", titleCount: 3 }],
      tagsTruncated: false,
    });
    client.setQueryData(["delay-profiles"], {
      activeProfileId: "p",
      revision: "r",
      profiles: [
        { id: "p", name: "Global", preferredProtocol: "either", torrentDelayMinutes: 0, usenetDelayMinutes: 0, bypassAboveFormatScore: null, mediaDomains: null, tagIds: null },
        { id: "s", name: "Anime wait", preferredProtocol: "either", torrentDelayMinutes: 60, usenetDelayMinutes: 0, bypassAboveFormatScore: null, mediaDomains: ["anime"], tagIds: null },
        { id: "t", name: "4K movies", preferredProtocol: "either", torrentDelayMinutes: 120, usenetDelayMinutes: 0, bypassAboveFormatScore: null, mediaDomains: ["movie"], tagIds: [7, 99] },
        { id: "u", name: "Spare", preferredProtocol: "either", torrentDelayMinutes: 5, usenetDelayMinutes: 0, bypassAboveFormatScore: null },
      ],
    });
    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, { client }, createElement(DelayProfilePanel))
    );
    expect(html).toContain("<strong>Anime wait</strong>: Anime");
    expect(html).toContain("<strong>4K movies</strong>: Movies with tag 4K, Removed tag #99");
    expect(html).toContain("<strong>Spare</strong>: Not used");
  });

  it("describes what a profile applies to", () => {
    const label = (id: number) => (id === 7 ? "4K" : `#${id}`);
    expect(delayProfileAppliesTo({ mediaDomains: ["series", "anime"] }, false, label)).toBe(
      "Series, Anime"
    );
    expect(delayProfileAppliesTo({ tagIds: [7] }, false, label)).toBe("Items tagged 4K");
    expect(delayProfileAppliesTo({}, true, label)).toContain("Default");
    expect(delayProfileAppliesTo({ mediaDomains: [], tagIds: null }, false, label)).toContain(
      "Not used"
    );
  });
});
