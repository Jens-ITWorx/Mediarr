import { describe, expect, it } from "vitest";
import { frozenOrder } from "./frozen-order.js";

const row = (id: string, progress = 0) => ({ id, progress });

describe("frozenOrder (OP051)", () => {
  it("passes the live list through when nothing is frozen", () => {
    const current = [row("a"), row("b")];
    expect(frozenOrder(null, current)).toEqual({ shown: current, changes: 0 });
  });

  it("keeps the frozen order but shows fresh values", () => {
    const view = frozenOrder([row("a", 0.1), row("b", 0.2)], [row("b", 0.5), row("a", 0.3)]);
    expect(view.shown).toEqual([row("a", 0.3), row("b", 0.5)]);
    expect(view.changes).toBe(2);
  });

  it("holds new rows back and keeps vanished rows in place", () => {
    const view = frozenOrder([row("a"), row("b"), row("c")], [row("a"), row("c"), row("d")]);
    expect(view.shown.map((entry) => entry.id)).toEqual(["a", "b", "c"]);
    expect(view.changes).toBe(2);
  });

  it("reports no changes for an unchanged list", () => {
    expect(frozenOrder([row("a"), row("b")], [row("a", 1), row("b", 1)]).changes).toBe(0);
  });
});
