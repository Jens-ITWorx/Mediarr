import { describe, expect, it } from "vitest";
import { artistActiveYears, artistHitFacts } from "./artist-hit-facts.js";

const hit = (over: Partial<Parameters<typeof artistHitFacts>[0]> = {}) => ({
  disambiguation: null,
  type: null,
  country: null,
  begin: null,
  end: null,
  ended: false,
  ...over,
});

describe("artist hit facts", () => {
  it("names the kind, country and active years", () => {
    expect(artistHitFacts(hit({ type: "Group", country: "GB", begin: "1962", end: "1970-04-10", ended: true }))).toBe(
      "Group · GB · 1962–1970"
    );
    expect(artistHitFacts(hit({ type: "Person", country: "BE", begin: "1990-05-01" }))).toBe(
      "Person · BE · active since 1990"
    );
  });

  it("handles missing and unusual values", () => {
    expect(artistActiveYears(hit({ begin: "1980", ended: true }))).toBe("from 1980, ended");
    expect(artistActiveYears(hit({ end: "2001" }))).toBe("until 2001");
    expect(artistHitFacts(hit({ type: "Other" }))).toBe("Other");
    expect(artistHitFacts(hit())).toBe("");
  });
});
