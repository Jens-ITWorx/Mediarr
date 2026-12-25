import { describe, expect, it } from "vitest";
import { baseGameMissing, orderByPart, type GamePart } from "./game-parts.js";

const entry = (kind: GamePart["kind"] | null, name = "Game", availability: "observed" | "missing" = "observed") => ({
  part: kind ? { kind, version: 0, name } : null,
  availability,
});

describe("Switch game parts", () => {
  it("says the base game is missing when only updates or DLC are on disk", () => {
    expect(baseGameMissing([entry("update"), entry("dlc")])).toBe(true);
    expect(baseGameMissing([entry("base", "Game", "missing"), entry("update")])).toBe(true);
    expect(baseGameMissing([entry("base"), entry("update")])).toBe(false);
    expect(baseGameMissing([entry(null)])).toBe(false);
    expect(baseGameMissing([])).toBe(false);
  });
  it("lists the base game, then updates, then DLC by name", () => {
    const list = [entry("dlc", "Pack 10"), entry("dlc", "Pack 2"), entry("update"), entry("base")];
    expect(orderByPart(list).map((item) => `${item.part!.kind} ${item.part!.name}`)).toEqual([
      "base Game", "update Game", "dlc Pack 2", "dlc Pack 10",
    ]);
    const plain = [entry(null), entry(null)];
    expect(orderByPart(plain)).toEqual(plain);
  });
});
