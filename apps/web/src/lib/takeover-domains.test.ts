import { describe, expect, it } from "vitest";
import { partialScopeDomain, takeoverDomainRows, TAKEOVER_DOMAINS } from "./takeover-domains.js";

const modes = (rows: { mode: string }[]) => rows.map((row) => row.mode);

describe("takeover state per media type (SN113)", () => {
  it("gives every media type the global mode outside Partial", () => {
    for (const mode of ["observe", "shadow", "full", "unmanaged"]) {
      expect(modes(takeoverDomainRows(mode, null))).toEqual(TAKEOVER_DOMAINS.map(() => mode));
      // a stray scope never makes one domain partial outside Partial
      expect(modes(takeoverDomainRows(mode, "series"))).toEqual(TAKEOVER_DOMAINS.map(() => mode));
    }
  });

  it("makes only the scope's media type partial; the rest stays in Observe", () => {
    const rows = takeoverDomainRows("partial", "series");
    expect(rows.map((row) => row.domain)).toEqual(["movie", "series", "music", "book", "audiobook"]);
    expect(modes(rows)).toEqual(["observe", "partial", "observe", "observe", "observe"]);
  });

  it("guesses nothing while the partial scope or the mode is unknown", () => {
    expect(modes(takeoverDomainRows("partial", null))).toEqual(TAKEOVER_DOMAINS.map(() => "unknown"));
    expect(modes(takeoverDomainRows(undefined, null))).toEqual(TAKEOVER_DOMAINS.map(() => "unknown"));
    expect(modes(takeoverDomainRows("bogus", "movie"))).toEqual(TAKEOVER_DOMAINS.map(() => "unknown"));
  });

  it("reads the scope domain from the takeover answer and refuses anything else", () => {
    expect(partialScopeDomain({ state: { mode: "partial", scope: { domain: "music" } } })).toBe("music");
    expect(partialScopeDomain({ state: { mode: "observe", scope: { domain: "music" } } })).toBeNull();
    expect(partialScopeDomain({ state: { mode: "partial", scope: { domain: "comics" } } })).toBeNull();
    expect(partialScopeDomain({ state: { mode: "partial" } })).toBeNull();
    expect(partialScopeDomain(null)).toBeNull();
    expect(partialScopeDomain("partial")).toBeNull();
  });
});
