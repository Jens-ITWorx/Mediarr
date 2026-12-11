import { describe, expect, it } from "vitest";
import { parseShadowTitle, shadowTitleLineKey, type ShadowTitleDecision } from "./shadow-title.js";

const base: ShadowTitleDecision = {
  comparedAt: "2026-11-02T10:00:00Z",
  occurredAt: null,
  itemTitle: null,
  status: "different_release",
  reason: null,
  mediarrRelease: "Dune.2021.2160p",
  mediarrQuality: null,
  donorRelease: "Dune.2021.1080p",
};

describe("SN116 shadow decisions per title", () => {
  it("parses saved comparisons and rejects malformed answers", () => {
    expect(parseShadowTitle({ truncated: false, decisions: [base] })?.decisions[0]?.mediarrRelease).toBe("Dune.2021.2160p");
    expect(parseShadowTitle({ truncated: false, decisions: [{ status: "same_release" }] })).toBeNull();
    expect(parseShadowTitle({ decisions: [] })).toBeNull();
  });

  it("never claims a winner the record does not name", () => {
    expect(shadowTitleLineKey(base)).toBe("shadowTitle.line.different");
    expect(shadowTitleLineKey({ ...base, mediarrRelease: null })).toBe("shadowTitle.line.notCompared");
    expect(shadowTitleLineKey({ ...base, status: "same_release" })).toBe("shadowTitle.line.same");
    expect(shadowTitleLineKey({ ...base, status: "mediarr_no_candidate" })).toBe("shadowTitle.line.none");
    expect(shadowTitleLineKey({ ...base, status: "acquisition_blocked" })).toBe("shadowTitle.line.blocked");
    expect(shadowTitleLineKey({ ...base, status: "error" })).toBe("shadowTitle.line.notCompared");
  });
});
