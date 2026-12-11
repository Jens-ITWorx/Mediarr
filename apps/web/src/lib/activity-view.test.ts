import { describe, expect, it } from "vitest";
import type { ActivityAction } from "@mediarr/contracts";
import {
  activityDayKey,
  activityDayKind,
  activityPhaseIcon,
  activityDuration,
  activityOutcome,
  contextEntityHref,
  liveIndicatorText,
  permissionSummary,
  reconnectedNotice,
  refusedCommandText,
  splitEvidence,
  stopPendingText,
  afterCancelFor,
} from "./activity-view.js";

describe("next steps after a stop (OP002)", () => {
  it("offers a replacement only for items that belong to a title", () => {
    expect(afterCancelFor({ entityTitle: "Dune", entityRef: "movie:1", grabRef: "g1" })).toEqual({
      title: "Dune",
      entityRef: "movie:1",
      grabRef: "g1",
    });
    expect(afterCancelFor({ entityTitle: "Scan", entityRef: null, grabRef: null })).toBeNull();
  });
});

describe("pending stop (OP020)", () => {
  it("shows the wait when this page sent the stop", () => {
    const now = 1_000_000_000;
    expect(stopPendingText(now - 40_000, now)).toBe("Stop requested · 40 s");
    expect(stopPendingText(now - 3 * 60_000, now)).toBe("Stop requested · 3 min");
    expect(stopPendingText(null, now)).toBe("Stop requested");
  });
});

describe("reconnected notice (OP124)", () => {
  it("names a gap of 15 seconds or more and stays quiet for blips", () => {
    const now = 1_000_000_000;
    expect(reconnectedNotice(null, now)).toBeNull();
    expect(reconnectedNotice(now - 5_000, now)).toBeNull();
    expect(reconnectedNotice(now - 4 * 60_000, now)).toBe("Updated after 4 min without a connection");
  });
});

const action = (over: Partial<ActivityAction>): ActivityAction => ({
  kind: "OPEN_ENTITY",
  label: "Open entity",
  enabled: true,
  disabledReason: null,
  href: "/movies/m1",
  command: null,
  ...over,
});

describe("activity view helpers", () => {
  it("OP011: measures finished work from start to completion", () => {
    expect(
      activityDuration({
        startedAt: "2026-11-06T10:00:00.000Z",
        completedAt: "2026-11-06T12:00:00.000Z",
        updatedAt: "2026-11-06T12:00:00.000Z",
      })
    ).toBe("2 h");
    expect(
      activityDuration({
        startedAt: "2026-11-06T10:00:00.000Z",
        completedAt: null,
        updatedAt: "2026-11-06T10:00:20.000Z",
      })
    ).toBe("under 1 min");
    expect(
      activityDuration({ startedAt: "bad", completedAt: null, updatedAt: "2026-11-06T10:00:00.000Z" })
    ).toBeNull();
  });

  it("OP011: an outcome has an icon and a word for every terminal phase", () => {
    expect(activityOutcome("COMPLETED")).toEqual({ tone: "success", icon: "check_circle", label: "Succeeded" });
    expect(activityOutcome("FAILED").tone).toBe("danger");
    expect(activityOutcome("CANCELLED").icon).toBe("block");
    expect(activityOutcome("DOWNLOADING").label).toBe("Not finished");
  });

  it("OP009: separates empty evidence from filled evidence", () => {
    const { filled, empty } = splitEvidence([
      { label: "a", value: "x" },
      { label: "b", value: null },
      { label: "c", value: "  " },
    ]);
    expect(filled.map((entry) => entry.label)).toEqual(["a"]);
    expect(empty.map((entry) => entry.label)).toEqual(["b", "c"]);
  });

  it("OP006: names the live connection in plain words", () => {
    expect(liveIndicatorText("live")).toEqual({ tone: "success", label: "Live" });
    expect(liveIndicatorText("interrupted").label).toBe("Connection lost, reconnecting…");
  });

  it("OP013: a refused command names the action, the item and the reason", () => {
    expect(refusedCommandText({ label: "Cancel" }, "Dune", "Observe mode denies this")).toEqual({
      title: "Cancel failed for Dune",
      body: "Observe mode denies this",
    });
    expect(refusedCommandText(undefined, undefined, null).title).toBe("The command was not accepted");
  });

  it("OP106: sums up who owns the path and who Mediarr runs as", () => {
    const base = { path: "/data/x", ownerUid: 0, ownerGid: 0, mode: "0755", processUid: 99, processGid: 100, fixCommand: "chown" };
    expect(permissionSummary(base)).toBe(
      "/data/x belongs to user 0, group 0, with rights 0755. Mediarr runs as user 99, group 100. Run this on the server to give it access:"
    );
    expect(permissionSummary({ ...base, ownerUid: null, processUid: null })).toBe(
      "Mediarr cannot read /data/x or its folder either."
    );
  });

  it("OP021: finds the item page for the context entity", () => {
    const items = [
      { entityRef: "movie:other", actions: [action({ href: "/movies/other" })] },
      { entityRef: "movie:m1", actions: [action({ kind: "OPEN_SEARCH", href: "/explorer" }), action({})] },
    ];
    expect(contextEntityHref(items, "movie:m1")).toBe("/movies/m1");
    expect(contextEntityHref(items, "movie:none")).toBeNull();
    expect(contextEntityHref(items, "")).toBeNull();
  });
});

describe("VI079/VI080 activity glyphs and days", () => {
  it("gives every phase a glyph", () => {
    expect(activityPhaseIcon("COMPLETED")).toBe("check_circle");
    expect(activityPhaseIcon("FAILED")).toBe("error");
  });
  it("names today and yesterday", () => {
    const now = new Date(2026, 10, 6, 15);
    expect(activityDayKey(new Date(2026, 10, 6, 1).toISOString())).toBe("2026-11-06");
    expect(activityDayKind("2026-11-06", now)).toBe("today");
    expect(activityDayKind("2026-11-05", now)).toBe("yesterday");
    expect(activityDayKind("2026-11-01", now)).toBe("date");
    expect(activityDayKey("nope")).toBeNull();
  });
});
