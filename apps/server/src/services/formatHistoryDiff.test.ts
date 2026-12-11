import { describe, expect, it } from "vitest";
import { conditionLabel, formatHistoryChanges } from "./formatHistoryDiff.js";

const doc = (version: number, formats: unknown) => ({ version, content: JSON.stringify(formats) });

describe("custom format history diff (ST030)", () => {
  it("diffs each version against the one before it", () => {
    const v1 = doc(1, [{ name: "x265", spec: { conditions: [{ type: "title", patterns: ["hevc"] }] } }, { name: "Old", spec: { conditions: [] } }]);
    const v2 = doc(2, [
      { name: "x265", spec: { conditions: [{ type: "videoCodec", codecs: ["x265"] }] } },
      { name: "HDR", spec: { conditions: [{ type: "hdr", formats: ["DV"], negate: true }] } },
    ]);
    const changes = formatHistoryChanges([v2, v1]);
    expect(changes.get(2)).toEqual({
      formatsAdded: ["HDR"],
      formatsRemoved: ["Old"],
      conditions: [{ format: "x265", added: ["videoCodec: x265"], removed: ["title: hevc"] }],
    });
    expect(changes.get(1)?.formatsAdded).toEqual(["x265", "Old"]);
  });

  it("refuses to guess when a document is unreadable", () => {
    const changes = formatHistoryChanges([doc(2, []), { version: 1, content: "{" }]);
    expect(changes.get(2)).toBeNull();
    expect(changes.get(1)).toBeNull();
  });

  it("labels conditions readably", () => {
    expect(conditionLabel({ type: "size", minBytes: 1, maxBytes: null, negate: true })).toBe("not size: minBytes 1");
    expect(conditionLabel({ type: "resolution", resolutions: [1080, 2160] })).toBe("resolution: 1080, 2160");
  });
});
