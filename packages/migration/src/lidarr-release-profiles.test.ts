import { describe, expect, it } from "vitest";
import { mapArrReleaseRestriction, validateArrRestrictionPayload } from "./arr-release-restrictions.js";

const lidarr = { app: "lidarr" as const, version: "2.9", location: "https://lidarr.fixture.invalid" };

describe("Lidarr release profiles", () => {
  it("map to music-domain reject rules with the same substring terms", () => {
    // The live Lidarr profile, 2026-12-10 (no name; Lidarr profiles have none).
    const mapped = mapArrReleaseRestriction(lidarr, { id: 1, required: [], ignored: ["remix", "mix"], tags: [], enabled: true, indexerId: 0 });
    expect(mapped.unsupported).toBeUndefined();
    expect(mapped.rules).toHaveLength(1);
    expect(mapped.rules[0]!.spec).toMatchObject({
      name: "lidarr release profile 1 (reject)",
      mode: "reject",
      scope: { type: "domain", id: "music" },
      alternatives: [{ type: "phrase", value: "remix" }, { type: "phrase", value: "mix" }],
    });
    expect(validateArrRestrictionPayload(lidarr, mapped.rules[0]).spec.scope).toEqual({ type: "domain", id: "music" });
  });

  it("refuses a Lidarr payload forged into another domain", () => {
    const mapped = mapArrReleaseRestriction(lidarr, { id: 1, required: ["FLAC"], ignored: [], tags: [], enabled: true, indexerId: 0 });
    const forged = { ...mapped.rules[0]!, spec: { ...mapped.rules[0]!.spec, scope: { type: "domain", id: "movie" } } };
    expect(() => validateArrRestrictionPayload(lidarr, forged)).toThrow(/scope/);
  });
});
