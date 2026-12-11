import { describe, expect, it } from "vitest";
import { describeNamingImpact } from "./NamingRenameImpact.js";

describe("naming rename impact copy", () => {
  it("states changes, review work and estimates plainly", () => {
    expect(
      describeNamingImpact({
        itemsScanned: 3,
        complete: true,
        filesScanned: 5,
        renamesBefore: 0,
        renamesAfter: 5,
        targetsChanged: 0,
        needsReviewAfter: 0,
      })
    ).toBe("No file name would change across 5 file(s) in the library.");
    expect(
      describeNamingImpact({
        itemsScanned: 400,
        complete: false,
        filesScanned: 900,
        renamesBefore: 0,
        renamesAfter: 880,
        targetsChanged: 880,
        needsReviewAfter: 2,
      })
    ).toMatch(
      /^880 file name\(s\) would change across the first 400 item\(s\).*an estimate.*2 would need review/
    );
  });
});
