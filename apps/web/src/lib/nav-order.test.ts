import { describe, expect, it } from "vitest";
import { dropNavItem, moveNavItem, orderNavItems } from "./nav-order.js";

const items = ["/movies", "/series", "/music", "/audiobooks"].map((to) => ({ to }));

describe("SN025 own order of media types", () => {
  it("puts named items first in the saved order and keeps the rest in place", () => {
    expect(orderNavItems(items, ["/audiobooks", "/gone"]).map((i) => i.to)).toEqual(["/audiobooks", "/movies", "/series", "/music"]);
    expect(orderNavItems(items, undefined).map((i) => i.to)).toEqual(["/movies", "/series", "/music", "/audiobooks"]);
  });

  it("moves one step with Alt+arrows and stops at the ends", () => {
    const order = items.map((i) => i.to);
    expect(moveNavItem(order, "/music", -1)).toEqual(["/movies", "/music", "/series", "/audiobooks"]);
    expect(moveNavItem(order, "/movies", -1)).toEqual(order);
    expect(moveNavItem(order, "/audiobooks", 1)).toEqual(order);
  });

  it("drops a dragged item on another's place", () => {
    const order = items.map((i) => i.to);
    expect(dropNavItem(order, "/audiobooks", "/movies")).toEqual(["/audiobooks", "/movies", "/series", "/music"]);
    expect(dropNavItem(order, "/movies", "/music")).toEqual(["/series", "/music", "/movies", "/audiobooks"]);
    expect(dropNavItem(order, "/x", "/music")).toEqual(order);
  });
});
