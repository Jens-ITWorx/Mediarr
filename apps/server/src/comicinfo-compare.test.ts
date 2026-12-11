import { describe, expect, it } from "vitest";
import { compareComicInfo } from "./routes/comicInfoCheck.js";

describe("OM068 ComicInfo compare (read only)", () => {
  it("reports only real disagreements and ignores case, spacing and leading zeros", () => {
    expect(
      compareComicInfo({ series: "  saga ", number: "#001", title: "Chapter One" }, { seriesTitle: "Saga", issueIdentifier: "1", issueTitle: "chapter one" })
    ).toEqual([]);
    expect(
      compareComicInfo({ series: "Saga", number: "2" }, { seriesTitle: "Paper Girls", issueIdentifier: "3", issueTitle: null })
    ).toEqual([
      { field: "series", archive: "Saga", mediarr: "Paper Girls" },
      { field: "number", archive: "2", mediarr: "3" },
    ]);
    expect(compareComicInfo({}, { seriesTitle: "Saga", issueIdentifier: "1", issueTitle: "x" })).toEqual([]);
  });
});
