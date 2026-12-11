import { describe, expect, it } from "vitest";
import { matchReadingList, normalizeAuthor, normalizeTitle, parseCsv, parseReadingList } from "./book-list-import.js";

const GOODREADS = `Book Id,Title,Author,Author l-f,ISBN,Exclusive Shelf\r
1,"The Name of the Wind (The Kingkiller Chronicle, #1)",Patrick Rothfuss,"Rothfuss, Patrick",="0756404746",to-read\r
2,"Dune",Frank Herbert,"Herbert, Frank",,read\r
3,"Unknown Book",Someone,"Someone",,to-read\r
4,"Emma",Other Author,"Author, Other",,to-read\r
`;

describe("OM039 reading-list CSV import", () => {
  it("parses quoted CSV with doubled quotes and CRLF", () => {
    expect(parseCsv('a,"b ""c"", d"\r\n1,2\n')).toEqual([["a", 'b "c", d'], ["1", "2"]]);
  });
  it("reads a Goodreads export with title, author and shelf", () => {
    const parsed = parseReadingList(GOODREADS);
    expect(parsed.ok && parsed.source).toBe("goodreads");
    expect(parsed.ok && parsed.entries[0]).toEqual({
      title: "The Name of the Wind (The Kingkiller Chronicle, #1)",
      author: "Patrick Rothfuss",
      shelf: "to-read",
    });
  });
  it("refuses a CSV without a title column", () => {
    expect(parseReadingList("Name,Writer\nx,y\n")).toEqual({ ok: false, reason: "noTitleColumn" });
  });
  it("normalises titles and Last, First authors", () => {
    expect(normalizeTitle("The Name of the Wind (The Kingkiller Chronicle, #1)")).toBe("name of the wind");
    expect(normalizeTitle("Dune: Deluxe Edition")).toBe("dune");
    expect(normalizeAuthor("Rothfuss, Patrick")).toBe("patrick rothfuss");
  });
  it("matches found, doubt and not found against library works only", () => {
    const parsed = parseReadingList(GOODREADS);
    if (!parsed.ok) throw new Error("parse");
    const results = matchReadingList(parsed.entries, [
      { workId: "w1", title: "The Name of the Wind", authorName: "Patrick Rothfuss", monitored: false },
      { workId: "w2", title: "Dune", authorName: "Frank Herbert", monitored: true },
      { workId: "w3", title: "Emma", authorName: "Jane Austen", monitored: false },
    ]);
    expect(results.map((r) => r.result.state)).toEqual(["found", "found", "notFound", "doubt"]);
  });
});
