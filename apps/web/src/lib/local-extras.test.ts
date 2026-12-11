import { describe, expect, it } from "vitest";
import { extraKindKey } from "./local-extras.js";

describe("FS034 extra kinds", () => {
  it("maps each kind to its label and unknown kinds to other", () => {
    expect(extraKindKey("featurette")).toBe("localExtras.kind.featurette");
    expect(extraKindKey("behindthescenes")).toBe("localExtras.kind.behindthescenes");
    expect(extraKindKey("surprise")).toBe("localExtras.kind.other");
  });
});
