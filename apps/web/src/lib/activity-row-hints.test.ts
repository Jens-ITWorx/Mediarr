import { describe, expect, it } from "vitest";
import type { ActivityItem } from "@mediarr/contracts";
import { activityRowHint, compactDuration, IMPORT_WAIT_WARNING_MS } from "./activity-row-hints.js";

const now = Date.parse("2026-11-06T12:00:00.000Z");
const item = (over: Partial<ActivityItem>): ActivityItem =>
  ({
    id: "grab:g1",
    type: "acquisition",
    bucket: "ACTIVE",
    domain: "movie",
    entityRef: "movie:m1",
    entityTitle: "Dune",
    phase: "DOWNLOADING",
    state: "downloading",
    grabRef: "g1",
    completedAt: null,
    updatedAt: "2026-11-06T11:00:00.000Z",
    error: null,
    ...over,
  }) as ActivityItem;

describe("activity row hints", () => {
  it("OP025: shows how long a finished download waits, and warns past the threshold", () => {
    const soon = activityRowHint(
      item({ state: "completed", phase: "DOWNLOADED", completedAt: "2026-11-06T11:30:00.000Z" }),
      now
    );
    expect(soon).toMatchObject({ tone: "meta" });
    expect(soon?.workbench).toBeUndefined();
    const late = activityRowHint(
      item({
        state: "completed",
        phase: "DOWNLOADED",
        completedAt: new Date(now - IMPORT_WAIT_WARNING_MS - 60_000).toISOString(),
      }),
      now
    );
    expect(late).toMatchObject({ tone: "warning", workbench: true });
  });

  it("OP026: explains an uncertain dispatch and offers the client check", () => {
    for (const state of ["dispatch_unknown", "reconciliation_required"])
      expect(activityRowHint(item({ state }), now)).toMatchObject({ tone: "warning", checkClient: true });
  });

  it("OP003: names the latest explanation with its time; quiet rows say nothing", () => {
    const stuck = activityRowHint(
      item({
        error: {
          code: "NO_SEEDERS",
          whatHappened: "Waiting for seeders",
          why: "",
          mediarrAction: "",
          userActionRequired: false,
        },
      }),
      now
    );
    expect(stuck?.text).toContain("Waiting for seeders");
    expect(activityRowHint(item({}), now)).toBeNull();
  });

  it("formats compact durations", () => {
    expect(compactDuration(5 * 60_000)).toContain("5");
    expect(compactDuration(3 * 3_600_000)).toContain("3");
    expect(compactDuration(3 * 86_400_000)).toContain("3");
  });
});
