import { describe, expect, it } from "vitest";
import { AVATAR_TONES, avatarTone, initials } from "./initials.js";

describe("initials in a fixed colour (SN104)", () => {
  it("takes first and last initial, or two letters of one word", () => {
    expect(initials("Jens Vermeulen")).toBe("JV");
    expect(initials("jens")).toBe("JE");
    expect(initials("anna-lies de smet")).toBe("AS");
    expect(initials("  ")).toBe("?");
    expect(initials("élise")).toBe("ÉL");
  });
  it("keeps one colour per name and never the accent", () => {
    expect(avatarTone("jens")).toBe(avatarTone(" Jens "));
    expect(AVATAR_TONES).toContain(avatarTone("someone"));
    expect(AVATAR_TONES.some((tone) => tone.includes("accent"))).toBe(false);
  });
});