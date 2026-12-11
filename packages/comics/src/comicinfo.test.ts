import { describe, expect, it } from "vitest";
import { parseComicInfo, serializeComicInfo } from "./comicinfo.js";

describe("ComicInfo.xml", () => {
  it("parses standard fields and keeps the issue Number as a STRING", () => {
    const xml = `<?xml version="1.0"?><ComicInfo>
      <Title>Sound and Fury</Title><Series>The Sandman</Series><Number>1.5</Number>
      <Volume>1</Volume><Year>1990</Year><Month>5</Month><Writer>Neil Gaiman</Writer>
      <Publisher>DC Comics</Publisher><PageCount>24</PageCount><StoryArc>The Kindly Ones</StoryArc>
    </ComicInfo>`;
    const info = parseComicInfo(xml);
    expect(info.series).toBe("The Sandman");
    expect(info.number).toBe("1.5"); // string, not 1.5 number
    expect(typeof info.number).toBe("string");
    expect(info.year).toBe(1990);
    expect(info.pageCount).toBe(24);
    expect(info.writer).toBe("Neil Gaiman");
    expect(info.storyArc).toBe("The Kindly Ones");
  });

  it("leaves absent or malformed declared page counts unknown", () => {
    expect(parseComicInfo("<ComicInfo><Series>X</Series></ComicInfo>").pageCount).toBeUndefined();
    expect(
      parseComicInfo("<ComicInfo><PageCount>not-a-number</PageCount></ComicInfo>").pageCount
    ).toBeUndefined();
  });

  it("preserves non-numeric issue identifiers verbatim (Annual 1, ½)", () => {
    expect(parseComicInfo("<ComicInfo><Number>Annual 1</Number></ComicInfo>").number).toBe(
      "Annual 1"
    );
    expect(parseComicInfo("<ComicInfo><Number>½</Number></ComicInfo>").number).toBe("½");
  });

  it("round-trips and preserves unknown fields (lossless for third-party tools)", () => {
    const xml = `<ComicInfo><Series>X</Series><Number>3</Number><Manga>Yes</Manga><Characters>A,B</Characters></ComicInfo>`;
    const info = parseComicInfo(xml);
    expect(info.extra).toBeDefined();
    const out = serializeComicInfo(info);
    const reparsed = parseComicInfo(out);
    expect(reparsed.series).toBe("X");
    expect(reparsed.number).toBe("3");
    // unknown Manga/Characters survived the write
    expect(out).toContain("Manga");
    expect(out).toContain("Characters");
    expect(reparsed.extra?.Manga).toBe("Yes");
  });

  it("serializes a patched ComicInfo with a valid XML declaration", () => {
    const out = serializeComicInfo({ series: "Y", number: "1", publisher: "Marvel" });
    expect(out.startsWith("<?xml")).toBe(true);
    expect(out).toContain("<Series>Y</Series>");
    expect(out).toContain("<Publisher>Marvel</Publisher>");
  });
});
