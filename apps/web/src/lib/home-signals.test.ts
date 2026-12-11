import { describe, expect, it } from "vitest";
import {
  attentionSince,
  failingNotificationChannels,
  firstSentence,
  healthLinkSearch,
  isStuckImport,
  nextSearchRound,
  addedDayBucket,
  addedDayLabels,
  parseActivitySearch,
  parseSystemSearch,
  sortAttention,
  splitStuckImports,
} from "./home-signals.js";

describe("Start page signals", () => {
  it("orders attention by severity, then the oldest open problem first (SN020)", () => {
    const rows = [
      { id: "w-new", severity: "warning" as const, first_seen_at: "2026-11-05T00:00:00Z", last_seen_at: "2026-11-06T00:00:00Z" },
      { id: "c-new", severity: "critical" as const, first_seen_at: "2026-11-06T00:00:00Z", last_seen_at: "2026-11-06T00:00:00Z" },
      { id: "c-old", severity: "critical" as const, first_seen_at: "2026-11-01T00:00:00Z", last_seen_at: "2026-11-06T00:00:00Z" },
      { id: "i", severity: "info" as const, last_seen_at: "2026-10-01T00:00:00Z" },
      { id: "w-old", severity: "warning" as const, first_seen_at: "2026-11-02T00:00:00Z", last_seen_at: "2026-11-06T00:00:00Z" },
    ];
    expect(sortAttention(rows).map((row) => row.id)).toEqual(["c-old", "c-new", "w-old", "w-new", "i"]);
    expect(attentionSince(rows[3]!)).toBe("2026-10-01T00:00:00Z");
  });

  it("separates finished-but-not-imported transfers from moving ones (SN015)", () => {
    const rows = [
      { id: "a", status: "downloading", failureReason: null },
      { id: "b", status: "completed", failureReason: "Import refused: no matching file." },
      { id: "c", status: "completed", failureReason: null },
      { id: "d", status: "reconciliation_required", failureReason: null },
    ];
    expect(isStuckImport(rows[2]!)).toBe(false);
    const { stuck, moving } = splitStuckImports(rows);
    expect(stuck.map((row) => row.id)).toEqual(["b", "d"]);
    expect(moving.map((row) => row.id)).toEqual(["a", "c"]);
    expect(firstSentence("Import refused: no matching file. Retry later.\nstack")).toBe("Import refused: no matching file.");
    expect(firstSentence("no period here")).toBe("no period here");
  });

  it("links the health number to the failing checks only when something fails (SN002)", () => {
    expect(healthLinkSearch(0)).toEqual({});
    expect(healthLinkSearch(2)).toEqual({ checks: "failing" });
    expect(parseSystemSearch({ checks: "failing" })).toEqual({ checks: "failing" });
    expect(parseSystemSearch({ checks: "all" })).toEqual({});
  });

  it("lists a failing notification channel by name (SN022)", () => {
    const channels = failingNotificationChannels([
      { id: "a", kind: "notification_delivery_failing", severity: "warning", title: 'Notification target "Telegram" is not delivering', first_seen_at: "2026-11-04T00:00:00Z", last_seen_at: "2026-11-06T00:00:00Z", actions: ["open:/integrations"] },
      { id: "b", kind: "notification_delivery_failing", severity: "warning", title: "Target down", last_seen_at: "2026-11-06T00:00:00Z", actions: ["open://evil.example"] },
      { id: "c", kind: "disk_full", severity: "critical", title: 'Disk "x"', last_seen_at: "2026-11-06T00:00:00Z" },
    ]);
    expect(channels).toEqual([
      { id: "a", name: "Telegram", since: "2026-11-04T00:00:00Z", href: "/integrations" },
      { id: "b", name: null, since: "2026-11-06T00:00:00Z", href: "/integrations" },
    ]);
  });

  it("keeps only known Activity keys as strings", () => {
    expect(parseActivitySearch({ open: "grab:1", tab: "history", other: "x", q: 3 })).toEqual({ open: "grab:1", tab: "history" });
  });
});

describe("next search round (VI019)", () => {
  const now = Date.parse("2026-11-06T20:00:00.000Z");
  it("names a future round by its time and an overdue one as imminent", () => {
    expect(nextSearchRound("2026-11-06T22:15:00.000Z", now)).toEqual({ kind: "at", at: "2026-11-06T22:15:00.000Z" });
    expect(nextSearchRound("2026-11-06T19:59:00.000Z", now)).toEqual({ kind: "soon" });
  });
  it("falls back when there is no usable schedule", () => {
    expect(nextSearchRound(undefined, now)).toBeNull();
    expect(nextSearchRound(null, now)).toBeNull();
    expect(nextSearchRound("garbage", now)).toBeNull();
  });
});

describe("recently added day labels (VI017)", () => {
  const now = new Date(2026, 10, 6, 15, 0);
  it("buckets by local calendar day", () => {
    expect(addedDayBucket(new Date(2026, 10, 6, 1, 0).toISOString(), now)).toBe("today");
    expect(addedDayBucket(new Date(2026, 10, 5, 23, 0).toISOString(), now)).toBe("yesterday");
    expect(addedDayBucket(new Date(2026, 10, 2, 12, 0).toISOString(), now)).toBe("thisWeek");
    expect(addedDayBucket(new Date(2026, 9, 2, 12, 0).toISOString(), now)).toBe("earlier");
    expect(addedDayBucket(undefined, now)).toBeNull();
  });
  it("labels only the first title of each group and never the older ones", () => {
    const rows = [
      new Date(2026, 10, 6, 9).toISOString(),
      new Date(2026, 10, 6, 8).toISOString(),
      new Date(2026, 10, 5, 8).toISOString(),
      new Date(2026, 10, 3, 8).toISOString(),
      new Date(2026, 9, 1, 8).toISOString(),
    ];
    expect(addedDayLabels(rows, (row) => row, now)).toEqual(["today", null, "yesterday", "thisWeek", null]);
  });
});
