import { describe, expect, it } from "vitest";
import { comicSeriesStatusLabel, latestIssueDate, splitMainNumbering } from "./comic-series-status.js";

describe("comic series status (OM070)", () => {
  it("names the run state and stays silent when unknown", () => {
    expect(comicSeriesStatusLabel("ongoing")).toBe("Ongoing");
    expect(comicSeriesStatusLabel("ended")).toBe("Finished");
    expect(comicSeriesStatusLabel("cancelled")).toBe("Cancelled");
    expect(comicSeriesStatusLabel("unknown")).toBeNull();
    expect(comicSeriesStatusLabel(undefined)).toBeNull();
  });
  it("finds the newest dated issue", () => {
    expect(latestIssueDate([{ coverDate: "2026-09" }, { coverDate: "2026-10-12" }, { coverDate: null }, { coverDate: "garbage" }])).toBe("2026-10-12");
    expect(latestIssueDate([])).toBeNull();
  });

  it("puts annuals and specials under the main numbering (OM064)", () => {
    const issues = [
      { id: "1", issueKind: "numbered" },
      { id: "a1", issueKind: "annual" },
      { id: "2", issueKind: "numbered" },
      { id: "s", issueKind: "special" },
    ];
    const split = splitMainNumbering(issues);
    expect(split.main.map((i) => i.id)).toEqual(["1", "2"]);
    expect(split.extras.map((i) => i.id)).toEqual(["a1", "s"]);
  });
});
