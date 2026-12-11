import { describe, expect, it } from "vitest";
import { settingsWriteClaims, SettingsWriteClaims } from "./settings-write-claims.js";
describe("Settings unresolved write claims", () => {
  it("retains issued and unknown claims across component/read-cache lifetimes, only exact known outcome releases", () => {
    const client = {}, claims = settingsWriteClaims(client), issued = claims.claim("actor", "client:create")!;
    expect(settingsWriteClaims(client)).toBe(claims);
    expect(claims.claim("actor", "client:create")).toBeNull();
    claims.settle(issued, false);
    expect(claims.snapshot()[0]).toMatchObject({ pending: false, uncertain: true });
    expect(claims.claim("actor", "client:create")).toBeNull();
    claims.settle(Symbol(), true); expect(claims.snapshot()).toHaveLength(1);
    claims.settle(issued, true); expect(claims.snapshot()).toHaveLength(0);
    expect(claims.claim("actor", "client:create")).not.toBeNull();
  });
  it("keeps foreign actors/families independent and removes completed entries instead of retaining payload closures", () => {
    const claims = new SettingsWriteClaims(), first = claims.claim("a", "client:1")!, other = claims.claim("b", "client:1")!;
    expect(claims.claim("a", "client:2")).not.toBeNull();
    claims.settle(first, true); expect(claims.snapshot().some(entry => entry.ticket === first)).toBe(false);
    expect(claims.snapshot().some(entry => entry.ticket === other)).toBe(true);
    expect(Object.keys(claims.snapshot()[0]!)).toEqual(["actor", "family", "ticket", "pending", "uncertain"]);
  });
});
