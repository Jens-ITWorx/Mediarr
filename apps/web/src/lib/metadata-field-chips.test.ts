import { describe, expect, it } from "vitest";
import { fieldChips } from "./metadata-field-chips.js";

describe("ST071 provider field chips", () => {
  it("groups supplied fields into categories in a fixed order and keeps the rest visible", () => {
    expect(fieldChips(["genres", "overview", "posterUrl", "title", "pageCount", "year", "cast"])).toEqual({
      categories: ["artwork", "plot", "cast", "genres", "dates"],
      other: ["pageCount"],
    });
  });
  it("is empty when the provider supplied nothing", () => {
    expect(fieldChips([])).toEqual({ categories: [], other: [] });
  });
});
