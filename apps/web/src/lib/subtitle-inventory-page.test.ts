import { expect, it } from "vitest";
import { subtitleInventoryPagination } from "./subtitle-inventory-page.js";

it("binds subtitle inventory navigation to its exact bounded request", () => {
  expect(subtitleInventoryPagination({ limit: 50, offset: 50, hasMore: true }, 50)).toEqual({
    limit: 50,
    offset: 50,
    hasMore: true,
  });
  for (const value of [
    null,
    [],
    {},
    { limit: 500, offset: 50, hasMore: true },
    { limit: 50, offset: 0, hasMore: true },
    { limit: 50, offset: 50, hasMore: "true" },
  ])
    expect(() => subtitleInventoryPagination(value, 50)).toThrow(/Unverified/);
  for (const offset of [-1, 0.5, 1_000_001, Infinity])
    expect(() =>
      subtitleInventoryPagination({ limit: 50, offset, hasMore: false }, offset)
    ).toThrow(/Unverified/);
});
