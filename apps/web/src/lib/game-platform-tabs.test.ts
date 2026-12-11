import { describe, expect, it } from "vitest";
import { platformTabs } from "./game-platform-tabs.js";

describe("game platform tabs", () => {
  it("puts All first with the total and orders platforms by size", () => {
    const tabs = platformTabs(
      [
        { id: "gba", name: "GBA", count: 90 },
        { id: "nds", name: "NDS", count: 312 },
        { id: "ps2", name: "PS2", count: 0 },
      ],
      ""
    );
    expect(tabs.map((tab) => [tab.id, tab.count])).toEqual([
      ["", 402],
      ["nds", 312],
      ["gba", 90],
    ]);
  });

  it("keeps the selected platform and works without counts", () => {
    expect(platformTabs([{ id: "ps2", name: "PS2", count: 0 }], "ps2").map((t) => t.id)).toEqual([
      "",
      "ps2",
    ]);
    expect(platformTabs([{ id: "pc", name: "PC" }], "")).toEqual([
      { id: "", name: "" },
      { id: "pc", name: "PC" },
    ]);
  });
});
