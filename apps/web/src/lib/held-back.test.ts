import { describe, expect, it } from "vitest";
import { englishCatalog } from "../i18n/messages.js";
import { nl } from "../i18n/nl.js";
import { heldBackLabelKey, isHeldBackSummary, jobTypeLabel } from "./held-back.js";

describe("held-back counter (SN111)", () => {
  it("reuses job names across operational views without inventing an unknown task", () => {
    expect(jobTypeLabel("library.integrity")).toBe(englishCatalog["heldBack.type.scan"]);
    expect(jobTypeLabel("rss.sync")).toBe(englishCatalog["heldBack.type.rss"]);
    expect(jobTypeLabel("series.sync-episodes")).toBe(englishCatalog["historyType.syncEpisodes"]);
    expect(jobTypeLabel("podcasts.download")).toBe(englishCatalog["heldBack.type.podcasts"]);
    expect(jobTypeLabel("audiobooks.m4b")).toBe(englishCatalog["ux.label.m4bConversion"]);
    expect(jobTypeLabel("custom.next-task")).toBe("custom.next-task");
    expect(jobTypeLabel("constructor")).toBe("constructor");
    expect(jobTypeLabel("Already readable title")).toBe("Already readable title");
  });

  it("names a group by job type, then family, then effect class", () => {
    expect(heldBackLabelKey({ kind: "acquire", jobType: null, effectClass: "ACQUISITION" })).toBe("heldBack.kind.acquire");
    expect(heldBackLabelKey({ kind: "import", jobType: "import.grab", effectClass: "FILESYSTEM_WRITE" })).toBe("heldBack.type.import");
    expect(heldBackLabelKey({ kind: "job", jobType: "rss.sync", effectClass: "ACQUISITION" })).toBe("heldBack.type.rss");
    expect(heldBackLabelKey({ kind: "job", jobType: "hunt.tick", effectClass: "ACQUISITION" })).toBe("heldBack.type.wanted");
    expect(heldBackLabelKey({ kind: "job", jobType: "library.rename-resume", effectClass: "FILESYSTEM_WRITE" })).toBe("heldBack.type.rename");
    expect(heldBackLabelKey({ kind: "job", jobType: "subtitles.place", effectClass: "FILESYSTEM_WRITE" })).toBe("heldBack.type.subtitles");
    expect(heldBackLabelKey({ kind: "job", jobType: "creator.retention", effectClass: "FILESYSTEM_DESTRUCTIVE" })).toBe("heldBack.effect.fileRemove");
    expect(heldBackLabelKey({ kind: "job", jobType: "tdarr.secondary.request", effectClass: "EXTERNAL_MUTATION" })).toBe("heldBack.effect.external");
    expect(heldBackLabelKey({ kind: "job", jobType: "unknown.kind", effectClass: null })).toBe("heldBack.type.other");
  });

  it("accepts only a well-formed answer, so an unknown count never reads as nothing held back", () => {
    const good = { since: "2026-11-08T12:00:00.000Z", until: "2026-11-09T12:00:00.000Z", total: 2, truncated: false, groups: [{ kind: "job", jobType: "rss.sync", effectClass: "ACQUISITION", count: 2, latestAt: "2026-11-09T11:00:00.000Z", latestReason: "observe", latestMode: "deny-all" }] };
    expect(isHeldBackSummary(good)).toBe(true);
    expect(isHeldBackSummary(null)).toBe(false);
    expect(isHeldBackSummary({ ...good, total: -1 })).toBe(false);
    expect(isHeldBackSummary({ ...good, since: "yesterday" })).toBe(false);
    expect(isHeldBackSummary({ ...good, groups: [{ kind: "other", count: 1 }] })).toBe(false);
    expect(isHeldBackSummary({ events: [] })).toBe(false);
  });

  it("has English and Dutch text for every key", () => {
    const keys = Object.keys(englishCatalog).filter((key) => key.startsWith("heldBack.") || key.startsWith("onboardingPaths."));
    expect(keys.length).toBeGreaterThan(40);
    for (const key of keys) expect(nl[key as keyof typeof nl], key).toBeTruthy();
  });
});
