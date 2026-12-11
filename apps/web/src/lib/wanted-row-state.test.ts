import { describe, expect, it } from "vitest";
import { nextWantedRef, wantedRowTransfer } from "./wanted-row-state.js";

describe("wanted row state", () => {
  it("prefers the server's active grab, then a grab started on this page", () => {
    const active = { status: "downloading", progress: 0.45 };
    expect(wantedRowTransfer({ resourceRef: "movie:a", activeTransfer: active }, new Set())).toBe(active);
    expect(wantedRowTransfer({ resourceRef: "movie:b" }, new Set(["movie:b"]))).toEqual({
      status: "sent",
      progress: null,
    });
    expect(wantedRowTransfer({ resourceRef: "movie:c", activeTransfer: null }, new Set())).toBeNull();
    expect(wantedRowTransfer({ resourceRef: null }, new Set())).toBeNull();
  });

  it("finds the next searchable row", () => {
    const refs = ["movie:a", null, "movie:c"];
    expect(nextWantedRef(refs, "movie:a")).toBe("movie:c");
    expect(nextWantedRef(refs, "movie:c")).toBeNull();
    expect(nextWantedRef(refs, "movie:x")).toBeNull();
  });
});
