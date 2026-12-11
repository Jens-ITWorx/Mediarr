import { describe, expect, it } from "vitest";
import { foldComicVariants, variantBase } from "./comic-variants.js";

const issue = (issueIdentifier: string, fileAssetId: string | null = null, issueKind = "numbered") => ({
  issueIdentifier,
  issueKind,
  fileAssetId,
});

describe("OM069 comic variant covers", () => {
  it("recognises single-letter and variant-word suffixes only", () => {
    expect(variantBase("12A")).toBe("12");
    expect(variantBase("12 Variant")).toBe("12");
    expect(variantBase("12.var2")).toBe("12");
    expect(variantBase("1.5B")).toBe("1.5");
    expect(variantBase("23.AU")).toBeNull();
    expect(variantBase("12")).toBeNull();
    expect(variantBase("Annual 1")).toBeNull();
  });
  it("folds variants under the plain number and keeps order", () => {
    const rows = foldComicVariants([issue("11"), issue("12B"), issue("12"), issue("12A", "f"), issue("13")]);
    expect(rows.map((row) => [row.issue.issueIdentifier, row.variants.map((v) => v.issueIdentifier)])).toEqual([
      ["11", []],
      ["12", ["12B", "12A"]],
      ["13", []],
    ]);
  });
  it("leads with the variant that has a file when there is no plain number", () => {
    const rows = foldComicVariants([issue("5A"), issue("5B", "file")]);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.issue.issueIdentifier).toBe("5B");
  });
  it("never folds real duplicates, tie-in numbering or extras", () => {
    expect(foldComicVariants([issue("7"), issue("7"), issue("7A")])).toHaveLength(3);
    expect(foldComicVariants([issue("23"), issue("23.AU")])).toHaveLength(2);
    expect(foldComicVariants([issue("1", null, "annual"), issue("1A", null, "annual")])).toHaveLength(2);
  });
});
