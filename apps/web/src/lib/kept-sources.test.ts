import { describe, expect, it } from "vitest";
import type { SourceReadiness } from "./cutover-readiness.js";
import { keepableSources, missingItemHref, sourceLinkStatusKey, type SourceLinkView } from "./kept-sources.js";

const instance = (location: string, optedIn: boolean) => ({
  location, optedIn, lastPreview: null, configApply: null, filesApply: null, prowlarrReconcile: null,
  shadowComparison: null, openConflicts: [], blockers: [], ready: false,
});
const readiness = {
  generatedAt: "2026-12-16T00:00:00.000Z",
  truncated: false,
  seerr: { personas: {} },
  apps: [
    { app: "radarr", verdict: "not_ready", lastActivityAt: null, downloadsChecked: false,
      instances: [instance("http://radarr:7878", true), instance("http://other:7878", false)] },
    { app: "sonarr", verdict: "not_ready", lastActivityAt: null, downloadsChecked: false,
      instances: [instance("http://sonarr:8989", true)] },
  ],
} as SourceReadiness;
const link = (patch: Partial<SourceLinkView>): SourceLinkView => ({
  id: "l1", app: "sonarr", location: "http://sonarr:8989", enabled: true, pathMappings: [],
  createdAt: "", updatedAt: "", lastRunAt: null, lastStatus: null, lastDetail: null, ...patch,
});

describe("kept sources", () => {
  it("offers only opted-in instances that are not kept yet", () => {
    expect(keepableSources(readiness, [link({})])).toEqual([{ app: "radarr", location: "http://radarr:7878" }]);
    expect(keepableSources(null, [])).toEqual([]);
  });

  it("names the state of a link, paused first", () => {
    expect(sourceLinkStatusKey(link({ enabled: false, lastStatus: "failed" }))).toBe("keptSources.status.paused");
    expect(sourceLinkStatusKey(link({ lastStatus: "ok" }))).toBe("keptSources.status.ok");
    expect(sourceLinkStatusKey(link({ lastStatus: "waiting" }))).toBe("keptSources.status.waiting");
    expect(sourceLinkStatusKey(link({}))).toBe("keptSources.status.pending");
  });

  it("links a missing item to where it lives in Mediarr", () => {
    expect(missingItemHref({ resourceRef: "movie:m1" })).toBe("/movie/m1");
    expect(missingItemHref({ resourceRef: "season:s1:2" })).toBe("/series/s1");
    expect(missingItemHref({ resourceRef: "artist:a1" })).toBe("/music/artists/a1");
    expect(missingItemHref({ resourceRef: "album:b1" })).toBe("/music");
  });
});
