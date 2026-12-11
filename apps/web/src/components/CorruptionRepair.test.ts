import { describe, expect, it } from "vitest";
import { ownerLabel, repairOutcome } from "./CorruptionRepair.js";

describe("corruption repair copy", () => {
  it("labels a movie and an episode owner", () => {
    expect(
      ownerLabel({ kind: "movie", identityId: "m", title: "Film", year: 2020, episode: null })
    ).toBe("Film (2020)");
    expect(
      ownerLabel({
        kind: "series",
        identityId: "s",
        title: "Show",
        year: null,
        episode: { identityId: "e", seasonNumber: 1, episodeNumber: 4 },
      })
    ).toBe("Show · S01E04");
  });

  it("states each outcome truthfully", () => {
    expect(repairOutcome({ status: "removed", filesRecycled: 1, reason: null }).tone).toBe(
      "success"
    );
    expect(repairOutcome({ status: "plan_only", filesRecycled: 0, reason: null }).text).toBe(
      "Planned only; nothing was recycled."
    );
    expect(
      repairOutcome({ status: "reconciliation_required", filesRecycled: 0, reason: "changed" })
    ).toEqual({ tone: "warning", text: "changed" });
  });
});
