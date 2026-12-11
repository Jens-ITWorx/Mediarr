import { describe, expect, it } from "vitest";
import { compareIssues, parseIssueIdentifier, sameIssue } from "./issue-identifier.js";

describe("parseIssueIdentifier", () => {
  it("parses plain, decimal, zero and negative numbers without coercion", () => {
    expect(parseIssueIdentifier("1").number).toBe(1);
    expect(parseIssueIdentifier("10").number).toBe(10);
    expect(parseIssueIdentifier("1.5").number).toBe(1.5);
    expect(parseIssueIdentifier("0").number).toBe(0);
    expect(parseIssueIdentifier("-1").number).toBe(-1);
    expect(parseIssueIdentifier("-1").kind).toBe("numbered");
  });

  it("parses fraction glyphs (½) as 0.5", () => {
    expect(parseIssueIdentifier("½").number).toBe(0.5);
    expect(parseIssueIdentifier("½").display).toBe("½");
  });

  it("keeps a trailing non-numeric marker as a suffix (23.AU), never dropping it", () => {
    const p = parseIssueIdentifier("23.AU");
    expect(p.number).toBe(23);
    expect(p.suffix).toBe("AU");
    expect(p.display).toBe("23.AU");
  });

  it("classifies annuals, specials, collected editions and one-shots", () => {
    expect(parseIssueIdentifier("Annual 2").kind).toBe("annual");
    expect(parseIssueIdentifier("Annual 2").number).toBe(2);
    expect(parseIssueIdentifier("Special").kind).toBe("special");
    expect(parseIssueIdentifier("Giant-Size 1").kind).toBe("special");
    expect(parseIssueIdentifier("Omnibus 1").kind).toBe("collected");
    expect(parseIssueIdentifier("TPB").kind).toBe("collected");
    expect(parseIssueIdentifier("").kind).toBe("one-shot");
  });

  it("treats non-numeric identifiers (α, ∞, text) as named issues, preserved verbatim", () => {
    expect(parseIssueIdentifier("α").kind).toBe("named");
    expect(parseIssueIdentifier("α").number).toBeNull();
    expect(parseIssueIdentifier("Director's Cut").kind).toBe("named");
    expect(parseIssueIdentifier("∞").raw).toBe("∞");
  });

  it("canonicalizes a named prefix's casing for display", () => {
    expect(parseIssueIdentifier("annual 1").display).toBe("Annual 1");
    expect(parseIssueIdentifier("SPECIAL 3").display).toBe("Special 3");
  });
});

describe("compareIssues — natural reading order", () => {
  it("orders numbered issues (incl. negatives + decimals) then annuals/specials/collected/named", () => {
    const raws = ["2", "Annual 1", "1", "-1", "1.5", "0", "½", "Special 1", "TPB", "α", "10"];
    const sorted = raws
      .map(parseIssueIdentifier)
      .sort(compareIssues)
      .map((p) => p.raw);
    expect(sorted).toEqual(["-1", "0", "½", "1", "1.5", "2", "10", "Annual 1", "Special 1", "TPB", "α"]);
  });

  it("orders 10 after 2 (numeric, not lexical)", () => {
    const sorted = ["10", "2", "1"].map(parseIssueIdentifier).sort(compareIssues).map((p) => p.raw);
    expect(sorted).toEqual(["1", "2", "10"]);
  });
});

describe("sameIssue", () => {
  it("treats equivalent identifiers as the same and distinct ones as different", () => {
    expect(sameIssue("1", "1")).toBe(true);
    expect(sameIssue("1.0", "1")).toBe(true);
    expect(sameIssue("1", "2")).toBe(false);
    expect(sameIssue("Annual 1", "1")).toBe(false); // an annual #1 is not issue #1
  });
});
