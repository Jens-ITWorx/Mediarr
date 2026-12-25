import { describe, expect, it } from "vitest";
import { importedCategorySetting } from "./imported-category-setting.js";

describe("imported category setting", () => {
  it("sends a filled category", () => {
    expect(importedCategorySetting({ supported: true, value: " done ", isEdit: false })).toEqual({ importedCategory: "done" });
    expect(importedCategorySetting({ supported: true, value: "done", isEdit: true })).toEqual({ importedCategory: "done" });
  });

  it("clears the stored category when an edit empties the field", () => {
    expect(importedCategorySetting({ supported: true, value: "  ", isEdit: true })).toEqual({ importedCategory: null });
  });

  it("sends nothing for a new client without a category or a client without categories", () => {
    expect(importedCategorySetting({ supported: true, value: "", isEdit: false })).toEqual({});
    expect(importedCategorySetting({ supported: false, value: "done", isEdit: true })).toEqual({});
  });
});
