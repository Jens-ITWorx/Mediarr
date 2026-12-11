import { describe, expect, it } from "vitest";
import { estimatedBytes, plainSlotLine, plainQualityLine, plainSpaceEstimate, plainSubtitleLine, qualityCeiling, targetRoot } from "./add-profile-plain.js";
import { formatBytes } from "./format.js";

describe("FS056 space estimate", () => {
  const profiles = [
    { id: "hd", isDefault: true, cutoff: "Bluray-1080p", sizeLimits: { "Bluray-1080p": { unit: "GiB" as const, prefGb: 2 } } },
    { id: "bare" },
  ];
  const GiB = 1024 ** 3;
  it("multiplies the per-episode size by the episodes and compares it with the free space", () => {
    const fits = plainSpaceEstimate({ qualityProfileId: null }, "series", profiles, 10, 100 * GiB);
    expect(fits).toEqual({ fits: true, text: `About ${formatBytes(20 * GiB)} for 10 episodes · fits in ${formatBytes(100 * GiB)} free` });
    expect(plainSpaceEstimate({ qualityProfileId: "hd" }, "series", profiles, 60, 100 * GiB)?.fits).toBe(false);
    expect(plainSpaceEstimate({ qualityProfileId: "hd" }, "movie", profiles, null, null)).toEqual({ fits: null, text: `About ${formatBytes(2 * GiB)} for this film` });
  });
  it("invents nothing without a size preference or an episode count", () => {
    expect(plainSpaceEstimate({ qualityProfileId: "bare" }, "movie", profiles, null, GiB)).toBeNull();
    expect(plainSpaceEstimate({ qualityProfileId: "hd" }, "series", profiles, null, GiB)).toBeNull();
  });
});

const quality = [
  { id: "hd", isDefault: true, cutoff: "Bluray-1080p", sizeLimits: { "Bluray-1080p": { unit: "GiB" as const, prefGb: 8 } } },
  { id: "uhd", cutoff: "WEBDL-2160p", sizeLimits: { "WEBDL-2160p": { unit: "MiB/min" as const, preferred: 100 } } },
  { id: "bare" },
];
const subtitles = [
  { id: "nl", isDefault: true, requirements: [{ language: "nl" }, { language: "en" }, { language: "nl" }] },
  { id: "none", requirements: [] },
];

describe("plain-language version setup (VI060)", () => {
  it("names the resolution ceiling, falling back to the quality name", () => {
    expect(qualityCeiling("Bluray-1080p")).toBe("1080p");
    expect(qualityCeiling("DVD")).toBe("DVD");
  });
  it("estimates size from a fixed or per-minute preference", () => {
    expect(estimatedBytes({ unit: "GiB", prefGb: 8 }, "movie")).toBe(8 * 1024 ** 3);
    expect(estimatedBytes({ unit: "MiB/min", preferred: 100 }, "series")).toBe(100 * 1024 * 1024 * 45);
    expect(estimatedBytes({ unit: "GiB", minGb: 2, maxGb: 4 }, "movie")).toBe(3 * 1024 ** 3);
    expect(estimatedBytes({ unit: "GiB" }, "movie")).toBeNull();
    expect(estimatedBytes(undefined, "movie")).toBeNull();
  });
  it("describes the inherited default in one line", () => {
    const line = plainSlotLine({ qualityProfileId: null, lifecycle: null }, "movie", quality, subtitles);
    expect(line).toContain("Quality upgrade stop goal: 1080p Blu-ray (Bluray-1080p)");
    expect(line).toContain("about ");
    expect(line).toContain("Subtitle preferences: NL; EN; NL");
    expect(line).not.toContain("up to");
  });
  it("says less when the profile says less, and nothing when it says nothing", () => {
    expect(plainSlotLine({ qualityProfileId: "bare", lifecycle: { subtitlesEnabled: false } }, "series", quality, subtitles)).toBe("no subtitles");
    expect(plainSlotLine({ qualityProfileId: "bare", lifecycle: { subtitleProfileId: "none" } }, "series", quality, subtitles)).toBe("No subtitle requirements configured");
    expect(plainSlotLine({ qualityProfileId: "uhd", lifecycle: { subtitleProfileId: "none" } }, "series", quality, [])).toMatch(/^Quality upgrade stop goal: 2160p WEB \(WEBDL-2160p\) · about .+ per episode$/);
  });
});

describe("target root (VI061)", () => {
  const roots = [
    { id: "b", label: "Films 4K", domain: "movie", created_at: "2026-02-01" },
    { id: "a", label: "Films", domain: "movie", created_at: "2026-01-01" },
    { id: "s", label: "Series", domain: "series", created_at: "2025-01-01" },
  ];
  it("uses the slot's own root, or the oldest root of the domain", () => {
    expect(targetRoot(roots, "b", "movie")?.label).toBe("Films 4K");
    expect(targetRoot(roots, null, "movie")?.label).toBe("Films");
    expect(targetRoot(roots, "gone", "movie")).toBeUndefined();
  });
});


describe("FS064 concrete policy intent", () => {
  it("does not call a cutoff the maximum when higher qualities remain allowed", () => {
    const line = plainQualityLine({ id: "p", allowed: ["WEBDL-1080p", "Remux-2160p"], cutoff: "WEBDL-1080p", upgradesAllowed: true });
    expect(line).toContain("2160p Remux (Remux-2160p)");
    expect(line).toContain("Quality upgrade stop goal: 1080p WEB (WEBDL-1080p)");
    expect(line).toContain("Upgrades enabled");
    expect(line).not.toMatch(/up to|maximum|ceiling/i);
  });
  it("retains distinct source identities and an explicit disabled upgrade rule", () => {
    const line = plainQualityLine({ id: "p", allowed: ["WEBDL-1080p", "WEBRip-1080p"], cutoff: "WEBRip-1080p", upgradesAllowed: false });
    expect(line).toContain("WEBDL-1080p");
    expect(line).toContain("WEBRip-1080p");
    expect(line).toContain("Upgrades disabled");
    expect(plainQualityLine({ id: "empty", allowed: [] })).toBe("No qualities allowed");
    expect(plainQualityLine(undefined)).toBeNull();
    expect(plainSubtitleLine({ id: "empty", requirements: [], audioExclusions: ["nl"], equivalences: { nl: ["nl-be"] } })).toBe("No subtitle requirements configured");
  });
  it("keeps subtitle flag/score/audio/equivalence conditions rather than claiming coverage", () => {
    const line = plainSubtitleLine({ id: "nl", requirements: [{ language: "nl", forced: "only", hearingImpaired: "no", minScore: 70, cutoffScore: 90 }], audioExclusions: ["nl"], equivalences: { nl: ["nl-be"] } });
    expect(line).toContain("forced: only");
    expect(line).toContain("hearing impaired: exclude");
    expect(line).toContain("minimum score 70");
    expect(line).toContain("upgrade stop score 90");
    expect(line).toContain("except forced-only: NL");
    expect(line).toContain("NL ← NL-BE");
    expect(line).not.toMatch(/present|on disk|available/i);
  });
});
