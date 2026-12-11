import { describe, expect, it } from "vitest";
import { vanishedMessages, type VanishedExplanation } from "./vanished-file.js";

describe("vanishedMessages", () => {
  it("maps the cause and recovery steps to catalog keys", () => {
    expect(
      vanishedMessages({ cause: "recycled", missingSince: null, at: null, recovery: ["restore-from-recycle", "search-again"] })
    ).toEqual({
      cause: "uxHealth.vanished.cause.recycled",
      steps: ["uxHealth.vanished.step.restore", "uxHealth.vanished.step.search"],
    });
  });
  it("drops values it does not know", () => {
    const future = { cause: "teleported", missingSince: null, at: null, recovery: ["pray"] } as unknown as VanishedExplanation;
    expect(vanishedMessages(future)).toEqual({ cause: null, steps: [] });
  });
});
