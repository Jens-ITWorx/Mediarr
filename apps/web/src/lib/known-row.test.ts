import { describe, expect, it } from "vitest";
import { findKnownRow } from "./known-row.js";

describe("known list row for a loading detail page (MA025)", () => {
  it("finds a row in an infinite library list", () => {
    const list = { pages: [{ items: [{ id: "a", title: "Arrival", year: 2016, posterUrl: "/api/v1/artwork/poster/a" }] }], pageParams: [0] };
    expect(findKnownRow([list], "a")).toEqual({ title: "Arrival", year: 2016, posterUrl: "/api/v1/artwork/poster/a" });
  });

  it("finds a row in a plain response and tolerates missing fields", () => {
    const overview = { movies: [{ identityId: "b", title: "Dune" }], total: 1 };
    expect(findKnownRow([undefined, null, overview], "b")).toEqual({ title: "Dune", year: null, posterUrl: null });
  });

  it("returns null for an unknown id or a row without a title", () => {
    expect(findKnownRow([{ movies: [{ id: "c" }] }], "c")).toBeNull();
    expect(findKnownRow([{ movies: [{ id: "c", title: "X" }] }], "d")).toBeNull();
  });
});
