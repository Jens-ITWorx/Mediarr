import { describe, expect, it } from "vitest";
import { NamingEngine } from "./engine.js";

describe("Book naming template validation", () => {
  it("validates actual Book tokens, including optional series and language", () => {
    expect(
      NamingEngine.validate(
        "{Author} - {Series} {SeriesPosition:00} - {Title} - {Language}",
        "book"
      )
    ).toEqual({ valid: true, unknownTokens: [] });
  });

  it.each(["{Season}", "{Artist}", "{UnknownBookToken}"])(
    "rejects a token outside the Book registry: %s",
    (template) => {
      expect(NamingEngine.validate(template, "book").valid).toBe(false);
    }
  );
});
