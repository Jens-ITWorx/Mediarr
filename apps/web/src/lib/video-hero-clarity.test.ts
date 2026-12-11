import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { refreshSeriesOptionsRelatedQueries } from "./edit-series-options.js";
import { describe, expect, it } from "vitest";
import type { SeriesOptionsSnapshot } from "@mediarr/contracts";
import { heroSetup, readHeroProfileCatalogs, seriesMonitoringDescription } from "./video-hero-clarity.js";
const setup = { profiles: [{ id: "setup", name: "Setup", domain: "series", isDefault: true, updatedAt: "2026-11-07", slots: [{ key: "main", label: "Main", qualityProfileId: "q", rootFolderId: null }] }] };
const quality = { profiles: [{ id: "q", name: "Quality", isDefault: true, allowed: ["WEBDL-1080p", "Remux-2160p"], cutoff: "WEBDL-1080p", upgradesAllowed: false }] };
const subtitles = { profiles: [{ id: "s", name: "Dutch", isDefault: true, requirements: [{ language: "nl", forced: "also", hearingImpaired: "only", minScore: 50, cutoffScore: 80 }], audioExclusions: ["nl"], equivalences: { nl: ["nl-be"] } }] };
const snapshot = (patch: Partial<SeriesOptionsSnapshot> = {}): SeriesOptionsSnapshot => ({ domain: "series", identityId: "series", revision: "a".repeat(64), policyState: "options", seriesType: "standard", storedMonitorMode: null, editable: true, ...patch });
describe("FS064 read-only Hero references", () => {
  it("resolves explicit/default setup while leaving unavailable or unknown assignments unknown", () => {
    const facts = readHeroProfileCatalogs(setup, quality, subtitles, "series");
    expect(heroSetup(facts, "setup")?.id).toBe("setup");
    expect(heroSetup(facts, null)?.id).toBe("setup");
    expect(heroSetup(facts, "deleted")).toBeNull();
    expect(heroSetup(facts, undefined)).toBeNull();
    expect(heroSetup({ ...facts, setups: [] }, null)).toBeNull();
  });
  it("rejects wrong-domain, duplicate and malformed catalogs before presenting policy facts", () => {
    expect(() => readHeroProfileCatalogs(setup, quality, subtitles, "movie")).toThrow();
    expect(() => readHeroProfileCatalogs(setup, { profiles: [...quality.profiles, ...quality.profiles] }, subtitles, "series")).toThrow();
    expect(() => readHeroProfileCatalogs(setup, { profiles: [{ ...quality.profiles[0], upgradesAllowed: "false" }] }, subtitles, "series")).toThrow();
    expect(() => readHeroProfileCatalogs(setup, quality, { profiles: [{ ...subtitles.profiles[0], requirements: [{ language: "nl", forced: "sometimes" }] }] }, "series")).toThrow();
    expect(() => readHeroProfileCatalogs({ profiles: [{ ...setup.profiles[0], slots: [...setup.profiles[0]!.slots, ...setup.profiles[0]!.slots] }] }, quality, subtitles, "series")).toThrow();
  });
  it("allows dangling saved references to remain explicit unknowns instead of deleting intent", () => {
    const facts = readHeroProfileCatalogs(setup, { profiles: [] }, { profiles: [] }, "series");
    expect(heroSetup(facts, null)?.slots[0]?.qualityProfileId).toBe("q");
  });
});
describe("FS081 stored rule visibility", () => {
  it("preserves nine distinct rules without turning them into a boolean", () => {
    const modes = ["all", "future", "missing", "existing", "pilot", "recent", "firstSeason", "lastSeason", "none"] as const;
    const descriptions = modes.map(storedMonitorMode => seriesMonitoringDescription(snapshot({ storedMonitorMode })));
    expect(new Set(descriptions).size).toBe(9);
    expect(descriptions.every(value => value.includes("new rows only"))).toBe(true);
  });
  it("keeps omitted/default choice unknown and legacy/invalid configuration under review", () => {
    const omitted = seriesMonitoringDescription(snapshot());
    expect(omitted).toContain("No explicit stored choice");
    expect(seriesMonitoringDescription(snapshot({ policyState: "default" }))).toBe(omitted);
    for (const policyState of ["legacy", "invalid"] as const) {
      const result = seriesMonitoringDescription(snapshot({ policyState, editable: false, seriesType: null }));
      expect(result).toContain("cannot be determined");
      expect(result).not.toBe(seriesMonitoringDescription(snapshot({ storedMonitorMode: "all" })));
    }
  });
});


describe("FS081 existing save-refresh integration", () => {
  it("refreshes an active scoped Hero after save without crossing another title", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    let selectedReads = 0, otherReads = 0;
    const selectedKey = ["library-series-options", "selected", "hero", "actor", false, "admin"];
    const otherKey = ["library-series-options", "other", "hero", "actor", false, "admin"];
    client.setQueryData(selectedKey, "before"); client.setQueryData(otherKey, "other");
    const selected = new QueryObserver(client, { queryKey: selectedKey, queryFn: async () => { selectedReads++; return "after"; } });
    const other = new QueryObserver(client, { queryKey: otherKey, queryFn: async () => { otherReads++; return "other"; } });
    const unsubscribe = selected.subscribe(() => {}), unsubscribeOther = other.subscribe(() => {});
    try {
      await refreshSeriesOptionsRelatedQueries(client, "selected");
      expect(selectedReads).toBe(1); expect(otherReads).toBe(0);
      expect(client.getQueryData(selectedKey)).toBe("after");
    } finally { unsubscribe(); unsubscribeOther(); client.clear(); }
  });
});
