import { describe, expect, it } from "vitest";
import type { VideoRecentUpgradesPage } from "@mediarr/contracts";
import { freshUpgrades, upgradeNoticeSeenMark, upgradeNoticeSubject } from "./upgrade-notice.js";

const facts = (quality: string | null) => ({
  quality,
  qualitySource: quality ? ("recorded-import" as const) : ("unknown" as const),
  formatScore: null,
  formatScoreSource: "unknown" as const,
});
function page(kind: "movie" | "series", rows: Array<{ id: string; title: string; at: string; before: string | null; after: string | null; episode?: boolean }>): VideoRecentUpgradesPage {
  return {
    cursor: null,
    nextCursor: null,
    complete: true,
    coverage: "captured-records-only",
    kind,
    q: "",
    window: { since: "2026-11-01T00:00:00.000Z", asOf: "2026-11-10T00:00:00.000Z" },
    items: rows.map((row) => ({
      card: { id: `p-${row.id}`, title: row.title, year: 2021, posterUrl: null, monitored: true },
      latestUpgrade: {
        id: row.id,
        kind,
        parentId: `p-${row.id}`,
        itemId: row.episode ? `e-${row.id}` : `p-${row.id}`,
        editionId: null,
        slot: "default",
        episode: row.episode ? { id: `e-${row.id}`, seasonNumber: 1, episodeNumber: 3, title: null } : null,
        recordedAt: row.at,
        outcome: "upgraded",
        reason: "quality_upgrade",
        before: facts(row.before),
        after: facts(row.after),
        policyDigest: "a".repeat(64),
        verification: "journal-recorded",
      },
    })),
  } as VideoRecentUpgradesPage;
}

describe("FS074 upgrade notice", () => {
  const now = Date.parse("2026-11-10T00:00:00.000Z");
  const movies = page("movie", [
    { id: "m1", title: "Dune", at: "2026-11-09T20:00:00.000Z", before: "1080p WEB-DL", after: "2160p Remux" },
    { id: "m2", title: "Old", at: "2026-11-05T20:00:00.000Z", before: "720p", after: "1080p" },
    { id: "m3", title: "Unknown", at: "2026-11-09T21:00:00.000Z", before: null, after: "1080p" },
  ]);
  const series = page("series", [
    { id: "s1", title: "Severance", at: "2026-11-09T22:00:00.000Z", before: "720p", after: "1080p", episode: true },
  ]);

  it("shows only recorded upgrades since the last look, newest first", () => {
    const items = freshUpgrades([movies, series], null, now);
    expect(items.map((item) => item.id)).toEqual(["s1", "m1"]);
    expect(items[1]).toMatchObject({ title: "Dune", before: "1080p WEB-DL", after: "2160p Remux" });
    expect(freshUpgrades([movies, series], "2026-11-09T21:30:00.000Z", now).map((item) => item.id)).toEqual(["s1"]);
    expect(freshUpgrades([movies, undefined], "2026-11-01T00:00:00.000Z", now).map((item) => item.id)).toEqual(["m1", "m2"]);
  });

  it("names episodes and marks the newest shown moment as seen", () => {
    const items = freshUpgrades([movies, series], null, now);
    expect(upgradeNoticeSubject(items[0]!)).toBe("Severance S01E03");
    expect(upgradeNoticeSubject(items[1]!)).toBe("Dune");
    expect(upgradeNoticeSeenMark(items)).toBe("2026-11-09T22:00:00.000Z");
    expect(upgradeNoticeSeenMark([])).toBeNull();
  });
});
