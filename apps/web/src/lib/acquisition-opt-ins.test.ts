import { describe, expect, it } from "vitest";
import {
  activeOptInCount,
  describeUpgradeStop,
  episodeCode,
  heldGrabsByClient,
  parseBonus,
  parseFloorGib,
  floorGib,
  parseYears,
  readAcquisitionOptIns,
  readFollowedPriority,
  readGlobalPauseReview,
  readHeldGrabs,
  summarizeGlobalPause,
} from "./acquisition-opt-ins.js";

const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

describe("FE101 global pause", () => {
  it("reads a review for the requested action only", () => {
    const review = { action: "pause", items: [{ grabId: id(1), title: "A", state: "downloading", snapshot: "a".repeat(64), reviewedAt: "2026-11-10T10:00:00.000Z" }], notApplicable: 1, truncated: false };
    expect(readGlobalPauseReview(review, "pause").items).toHaveLength(1);
    expect(() => readGlobalPauseReview(review, "resume")).toThrow();
    expect(() => readGlobalPauseReview({ ...review, items: [{ ...review.items[0], snapshot: "x" }] }, "pause")).toThrow();
  });
  it("summarizes outcomes and counts what was not attempted", () => {
    const receipt = { action: "pause", results: [{ grabId: id(1), outcome: "confirmed" }, { grabId: id(2), outcome: "changed" }] };
    expect(summarizeGlobalPause(receipt, "pause", [id(1), id(2), id(3)])).toEqual({ confirmed: 1, unconfirmed: 0, changed: 1, notAttempted: 1 });
    expect(() => summarizeGlobalPause(receipt, "pause", [id(1)])).toThrow(); // a result nobody asked for
    expect(() => summarizeGlobalPause({ ...receipt, results: [receipt.results[0], receipt.results[0]] }, "pause", [id(1)])).toThrow();
  });
});

describe("FE012 followed priority", () => {
  it("accepts well-formed suggestions and rejects malformed ones", () => {
    const row = { grabId: id(1), title: "Show.S03E02", seriesTitle: "Show", season: 3, episode: 2, lastPlayedAt: "2026-11-09T20:00:00Z", downloadClientId: "c1", externalClientJobId: "abc" };
    expect(readFollowedPriority({ recentDays: 14, backfill: 2, suggestions: [row] }).suggestions).toHaveLength(1);
    expect(() => readFollowedPriority({ recentDays: 14, backfill: 2, suggestions: [{ ...row, season: -1 }] })).toThrow();
    expect(() => readFollowedPriority(null)).toThrow();
    expect(episodeCode(3, 2)).toBe("S03E02");
  });
});

describe("FE082 held grabs", () => {
  it("groups per client with the earliest hold", () => {
    const parsed = readHeldGrabs({ enabled: true, held: [
      { id: "1", title: "A", resourceRef: "movie:1", clientId: "c1", clientName: "qBit", heldAt: "2026-11-10T10:05:00Z" },
      { id: "2", title: "B", resourceRef: "movie:2", clientId: "c1", clientName: "qBit", heldAt: "2026-11-10T10:00:00Z" },
      { id: "3", title: "C", resourceRef: "movie:3", clientId: "c2", clientName: null, heldAt: "2026-11-10T11:00:00Z" },
    ] });
    expect(heldGrabsByClient(parsed.held)).toEqual([
      { clientId: "c1", clientName: "qBit", count: 2, since: "2026-11-10T10:00:00Z" },
      { clientId: "c2", clientName: null, count: 1, since: "2026-11-10T11:00:00Z" },
    ]);
    expect(() => readHeldGrabs({ enabled: "yes", held: [] })).toThrow();
  });
});

describe("opt-in rule settings", () => {
  it("reads malformed parts as off, never on", () => {
    const parsed = readAcquisitionOptIns({ holdGrabs: false, foreignAudioSubtitleProfile: null, familyDutchAudioScore: 99999,
      upgradeStop: { a: { watched: true, afterYears: null }, b: { watched: "yes", afterYears: 2 }, c: { watched: false, afterYears: 99 } },
      importMinFreeSpace: { bytes: null, defaultBytes: 104857600, donors: [{ app: "sonarr", location: "x", bytes: -1, at: "t" }] },
      revisionPreference: { movie: "sometimes", series: "doNotPrefer", donors: [{ app: "sonarr", location: "x", value: "doNotPrefer", at: "t" }, { app: "radarr", location: "y", value: "x", at: "t" }] },
      languageProfiles: [], qualityProfiles: [{ id: "a", name: "HD" }] });
    expect(parsed.importMinFreeSpace).toEqual({ bytes: null, defaultBytes: 104857600, donors: [] });
    expect(parsed.revisionPreference).toEqual({ series: "doNotPrefer", donors: [{ app: "sonarr", location: "x", value: "doNotPrefer", at: "t" }] });
    expect(parsed.familyDutchAudioScore).toBeNull();
    expect(Object.keys(parsed.upgradeStop)).toEqual(["a"]);
    expect(activeOptInCount(parsed)).toBe(1);
    expect(describeUpgradeStop(undefined)).toMatch(/./);
    expect(describeUpgradeStop({ watched: true, afterYears: 3 })).toContain("3");
  });
  it("parses typed numbers strictly", () => {
    expect(parseYears("")).toBeNull();
    expect(parseYears("5")).toBe(5);
    expect(parseYears("0")).toBe("invalid");
    expect(parseYears("51")).toBe("invalid");
    expect(parseYears("2.5")).toBe("invalid");
    expect(parseBonus(" ")).toBeNull();
    expect(parseBonus("250")).toBe(250);
    expect(parseBonus("10001")).toBe("invalid");
    expect(parseBonus("-1")).toBe("invalid");
    expect(parseFloorGib("")).toBeNull();
    expect(parseFloorGib("100")).toBe(100 * 1024 ** 3);
    expect(parseFloorGib("0,5")).toBe(512 * 1024 ** 2);
    expect(parseFloorGib("10241")).toBe("invalid");
    expect(parseFloorGib("-1")).toBe("invalid");
    expect(floorGib(100 * 1024 ** 2)).toBe("0.098");
  });
});
