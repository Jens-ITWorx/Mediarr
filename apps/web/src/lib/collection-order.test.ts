import { describe, expect, it } from "vitest";
import { moveCollectionMember, orderCollectionMembers } from "./collection-order.js";

const members = [
  { id: "c", position: 0, year: 2019 },
  { id: "x", position: 1, year: null },
  { id: "a", position: 2, year: 2008 },
  { id: "b", position: 3, year: 2008 },
];

describe("collection viewing order (FS114)", () => {
  it("sorts by release year with unknown years last", () => {
    expect(orderCollectionMembers(members, "release").map((m) => m.id)).toEqual(["a", "b", "c", "x"]);
  });
  it("keeps the saved order", () => {
    expect(orderCollectionMembers([...members].reverse(), "saved").map((m) => m.id)).toEqual(["c", "x", "a", "b"]);
  });
  it("moves one step and refuses moves off the list", () => {
    expect(moveCollectionMember(["a", "b", "c"], 1, -1)).toEqual(["b", "a", "c"]);
    expect(moveCollectionMember(["a", "b", "c"], 2, 1)).toBeNull();
    expect(moveCollectionMember(["a", "b", "c"], 0, -1)).toBeNull();
  });
});
