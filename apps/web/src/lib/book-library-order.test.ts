import { describe, expect, it } from "vitest";
import { bookSortKeys, bookSortSteps } from "./book-library-order.js";
import { orderRecords } from "./worker-order.js";

describe("MA047 book library order", () => {
  const books = [
    { title: "Book 10", identityId: "c", year: 2001, sizeBytes: 5 },
    { title: "Book 9", identityId: "b", year: null, sizeBytes: null },
    { title: "Alpha", identityId: "a", year: 2010, sizeBytes: 9 },
  ];
  const order = (sort: Parameters<typeof bookSortKeys>[0], wanted: number[] = [0, 0, 0]) =>
    orderRecords(
      books.map((work, index) => ({ text: work.title.toLowerCase(), keys: bookSortKeys(sort, work, "Author", wanted[index]!) })),
      "",
      bookSortSteps(sort, true)
    ).map((index) => books[index]!.title);

  it("keeps the familiar orders", () => {
    expect(order("title")).toEqual(["Alpha", "Book 9", "Book 10"]);
    expect(order("year")).toEqual(["Alpha", "Book 10", "Book 9"]);
    expect(order("size-desc")).toEqual(["Alpha", "Book 10", "Book 9"]);
    expect(order("size-asc")).toEqual(["Book 10", "Alpha", "Book 9"]);
    expect(order("wanted", [1, 3, 0])).toEqual(["Book 9", "Book 10", "Alpha"]);
  });
});
