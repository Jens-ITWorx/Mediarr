import { describe, expect, it } from "vitest";
import { parseArcMembers } from "./ComicStoryArcs.js";

describe("story arc member lines", () => {
  it("reads 'Series #issue' lines, using the last # so titles may contain one", () => {
    expect(parseArcMembers("Saga #1\n\n  Batman #1 #5  \n")).toEqual({
      ok: true,
      members: [
        { seriesTitle: "Saga", issueIdentifier: "1" },
        { seriesTitle: "Batman #1", issueIdentifier: "5" },
      ],
    });
  });
  it("reports the first malformed line", () => {
    expect(parseArcMembers("Saga #1\nno issue here\n#3")).toEqual({ ok: false, line: 2 });
  });
});
