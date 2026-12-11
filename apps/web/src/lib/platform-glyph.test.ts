import { describe, expect, it } from "vitest";
import { platformGlyph } from "./platform-glyph.js";

describe("platform glyph", () => {
  it("draws computers, handhelds and consoles apart", () => {
    expect(platformGlyph("PC")).toBe("computer");
    expect(platformGlyph("DOS")).toBe("computer");
    expect(platformGlyph("NDS")).toBe("stay_current_landscape");
    expect(platformGlyph("Switch")).toBe("stay_current_landscape");
    expect(platformGlyph("PS2")).toBe("sports_esports");
    expect(platformGlyph("PSX")).toBe("sports_esports");
    expect(platformGlyph(null)).toBe("sports_esports");
  });
});
