import { describe, expect, it } from "vitest";
import { providerAccountPatch } from "./subtitle-provider-account.js";

describe("providerAccountPatch", () => {
  it("sends a typed account, removes it on request and otherwise keeps the stored one", () => {
    expect(providerAccountPatch(" viewer ", "pw", false)).toEqual({ account: { username: "viewer", password: "pw" } });
    expect(providerAccountPatch("viewer", "", false)).toEqual({ account: { username: "viewer" } });
    expect(providerAccountPatch("", "", false)).toEqual({});
    expect(providerAccountPatch("   ", "pw", false)).toEqual({});
    expect(providerAccountPatch("viewer", "pw", true)).toEqual({ account: null });
  });
});
