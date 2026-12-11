import { describe, expect, it } from "vitest";
import { savedTestRows, withSavedTest, withoutSavedTest } from "./format-tests.js";

describe("saved format examples (ST031)", () => {
  it("adds, replaces and removes an example by title", () => {
    const one = withSavedTest(undefined, " Movie.2160p ", true);
    expect(one).toEqual([{ title: "Movie.2160p", shouldMatch: true }]);
    expect(withSavedTest(one, "Movie.2160p", false)).toEqual([{ title: "Movie.2160p", shouldMatch: false }]);
    expect(withSavedTest(one, "  ", true)).toEqual(one);
    expect(withoutSavedTest(one, "Movie.2160p")).toEqual([]);
  });

  it("lines examples up with the latest check", () => {
    const rows = savedTestRows(
      [
        { title: "A", shouldMatch: true },
        { title: "B", shouldMatch: false },
        { title: "C", shouldMatch: true },
      ],
      [
        { title: "A", expected: true, actual: true, passed: true },
        { title: "B", expected: false, actual: true, passed: false },
      ]
    );
    expect(rows.map((row) => row.state)).toEqual(["passed", "failed", "unchecked"]);
  });
});
