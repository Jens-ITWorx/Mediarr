import { describe, expect, it } from "vitest";
import { bookLengthLine, bookPageCount, readingHours } from "./book-reading-time.js";

describe("OM042 page count and reading time", () => {
  it("reads the recorded page count and rejects implausible values", () => {
    expect(bookPageCount([{ field: "pageCount", value: 412 }])).toBe(412);
    expect(bookPageCount([{ field: "pageCount", value: "300" }])).toBe(300);
    expect(bookPageCount([{ field: "pageCount", value: 0 }])).toBeNull();
    expect(bookPageCount([{ field: "pageCount", value: 12.5 }])).toBeNull();
    expect(bookPageCount([{ field: "description", value: "x" }])).toBeNull();
    expect(bookPageCount(undefined)).toBeNull();
  });
  it("estimates whole hours at fifty pages an hour", () => {
    expect(readingHours(450)).toBe(9);
    expect(readingHours(20)).toBe(0);
  });
  it("says nothing without a page count", () => {
    expect(bookLengthLine(null)).toBeNull();
    expect(bookLengthLine(450)).toContain("450");
    expect(bookLengthLine(450)).toContain("9");
  });
});
