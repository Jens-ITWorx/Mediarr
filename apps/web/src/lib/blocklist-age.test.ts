import { describe, expect, it } from "vitest";
import { liftBlocks, yearAgoCutoff } from "./blocklist-age.js";

describe("OP091 old blocks", () => {
  it("cuts off 365 days back at the start of the UTC day", () => {
    expect(yearAgoCutoff(Date.parse("2026-11-10T15:42:00.000Z"))).toBe("2025-11-10T00:00:00.000Z");
    expect(yearAgoCutoff(Date.parse("2026-11-10T00:00:01.000Z"))).toBe(yearAgoCutoff(Date.parse("2026-11-10T23:59:59.000Z")));
  });

  it("lifts each block through the remove call and reports the refused ones", async () => {
    const calls: string[] = [];
    const result = await liftBlocks(["a", "b", "c"], async (id) => {
      calls.push(id);
      if (id === "b") throw new Error("refused");
    });
    expect(calls).toEqual(["a", "b", "c"]);
    expect(result).toEqual({ lifted: 2, refused: ["b"] });
  });
});
