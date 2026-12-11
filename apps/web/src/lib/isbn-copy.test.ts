import { describe, expect, it } from "vitest";
import { copyableIsbn } from "./isbn-copy.js";

describe("copyableIsbn (OM044)", () => {
  it("normalises valid ISBN-13 and ISBN-10 values", () => {
    expect(copyableIsbn("978-0-306-40615-7")).toBe("9780306406157");
    expect(copyableIsbn("0 306 40615 2")).toBe("0306406152");
    expect(copyableIsbn("080442957x")).toBe("080442957X");
  });
  it("refuses values with a wrong check digit or shape", () => {
    expect(copyableIsbn("9780306406158")).toBeNull();
    expect(copyableIsbn("0306406153")).toBeNull();
    expect(copyableIsbn("B00ABC1234")).toBeNull();
    expect(copyableIsbn(null)).toBeNull();
  });
});
