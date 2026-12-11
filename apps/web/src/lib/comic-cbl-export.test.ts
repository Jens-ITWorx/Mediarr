import { describe, expect, it } from "vitest";
import { buildCbl, cblFileName, collectCblMembers, type CblMember } from "./comic-cbl-export.js";

const member = (position: number, seriesTitle: string, issueIdentifier: string, linked?: CblMember["linkedIssue"]): CblMember => ({
  position,
  seriesTitle,
  issueIdentifier,
  linkedIssue: linked ?? null,
});

describe("OM074 CBL export", () => {
  it("writes books in reading order with escaped attributes", () => {
    const xml = buildCbl("Crisis & Co", [member(2, "Flash", "2"), member(1, 'Batman "Year One"', "1")]);
    expect(xml).toContain("<Name>Crisis &amp; Co</Name>");
    expect(xml.indexOf("Batman &quot;Year One&quot;")).toBeLessThan(xml.indexOf('Series="Flash"'));
    expect(xml).toContain('<Book Series="Flash" Number="2" />');
  });
  it("prefers the valid linked library issue", () => {
    const xml = buildCbl("L", [
      member(1, "Recorded", "1", { state: "valid", seriesTitle: "Library Series", issueIdentifier: "1A" }),
      member(2, "Kept", "2", { state: "invalid", seriesTitle: "Ignored", issueIdentifier: "9" }),
    ]);
    expect(xml).toContain('Series="Library Series" Number="1A"');
    expect(xml).toContain('Series="Kept" Number="2"');
  });
  it("makes a safe file name", () => {
    expect(cblFileName("Crisis / Infinite: Earths?")).toBe("Crisis Infinite Earths.cbl");
    expect(cblFileName("***")).toBe("reading-list.cbl");
  });
  it("collects every page and stops at the bound", async () => {
    const pages = [
      { items: [member(1, "A", "1"), member(2, "A", "2")], pagination: { limit: 2, hasMore: true } },
      { items: [member(3, "A", "3")], pagination: { limit: 2, hasMore: false } },
    ];
    const seen: number[] = [];
    const all = await collectCblMembers(async (offset) => {
      seen.push(offset);
      return pages[offset / 2]!;
    });
    expect(seen).toEqual([0, 2]);
    expect(all).toMatchObject({ truncated: false });
    expect(all.members).toHaveLength(3);
    const bounded = await collectCblMembers(async () => pages[0]!, 2);
    expect(bounded.truncated).toBe(true);
  });
});
