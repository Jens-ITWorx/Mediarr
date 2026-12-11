import { describe, expect, it } from "vitest";
import { describeReapply } from "./SeriesMonitoringReapply.js";

describe("series monitoring reapplication copy", () => {
  it("states no-op and changes, noting files stay on disk", () => {
    expect(
      describeReapply({ episodes: 4, toMonitor: 0, toUnmonitor: 0, unmonitoredWithFiles: 0 })
    ).toBe("Nothing changes: all 4 episode(s) already match this mode.");
    expect(
      describeReapply({ episodes: 4, toMonitor: 1, toUnmonitor: 2, unmonitoredWithFiles: 1 })
    ).toBe(
      "1 episode(s) will be monitored and 2 unmonitored (1 of them have files, which stay on disk). Specials are not changed."
    );
    // With a specials choice the review includes season-0 rows, so the note is dropped.
    expect(
      describeReapply({
        episodes: 4,
        toMonitor: 1,
        toUnmonitor: 0,
        unmonitoredWithFiles: 0,
        specials: "monitor",
      })
    ).toBe("1 episode(s) will be monitored and 0 unmonitored.");
  });
});
