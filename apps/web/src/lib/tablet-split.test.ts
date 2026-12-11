import { describe, expect, it } from "vitest";
import { detailPlacement, selectedRow, TABLET_SPLIT_QUERY } from "./tablet-split.js";

describe("MA081 tablet list and detail", () => {
  it("puts the open detail beside the list on a tablet and under its row elsewhere", () => {
    expect(detailPlacement(true, "a", "a")).toBe("side");
    expect(detailPlacement(false, "a", "a")).toBe("inline");
    expect(detailPlacement(true, "a", "b")).toBe("none");
    expect(detailPlacement(false, null, "b")).toBe("none");
    expect(TABLET_SPLIT_QUERY).toContain("768px");
  });

  it("closes the side pane when the row leaves the list", () => {
    const rows = [{ id: "a" }, { id: "b" }];
    expect(selectedRow(rows, "b")).toEqual({ id: "b" });
    expect(selectedRow(rows, "gone")).toBeNull();
    expect(selectedRow(rows, null)).toBeNull();
  });
});
