import { describe, expect, it } from "vitest";
import { clearFreshSetup, isFreshSetup, markFreshSetup, passkeyFirstAvailable, showsStrongSignInOffer } from "./sign-in-flow.js";
import { effectiveRole, previewAllowsRequest, sessionAsPreviewed } from "./view-as-role.js";
import { isReadOnlyRole, mutationControlState } from "./read-only-role.js";
import type { SessionResponse } from "@mediarr/contracts";

function memory() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

describe("SN083 passkey first", () => {
  it("leads with the passkey only when the account has one and the browser can use it", () => {
    expect(passkeyFirstAvailable(true, true)).toBe(true);
    expect(passkeyFirstAvailable(true, false)).toBe(false);
    expect(passkeyFirstAvailable(false, true)).toBe(false);
  });
});

describe("SN079 strong sign-in offer", () => {
  it("is marked after setup and cleared by Skip", () => {
    const store = memory();
    expect(isFreshSetup(store)).toBe(false);
    markFreshSetup(store);
    expect(isFreshSetup(store)).toBe(true);
    clearFreshSetup(store);
    expect(isFreshSetup(store)).toBe(false);
  });
  it("shows only for a fresh administrator without a second factor", () => {
    expect(showsStrongSignInOffer(true, "admin", false)).toBe(true);
    expect(showsStrongSignInOffer(true, "admin", true)).toBe(false);
    expect(showsStrongSignInOffer(true, "user", false)).toBe(false);
    expect(showsStrongSignInOffer(false, "admin", false)).toBe(false);
  });
  it("survives a storage that throws", () => {
    const broken = { getItem: () => { throw new Error("x"); }, setItem: () => { throw new Error("x"); }, removeItem: () => { throw new Error("x"); } };
    expect(() => markFreshSetup(broken)).not.toThrow();
    expect(isFreshSetup(broken)).toBe(false);
  });
});

describe("SN095 view as role", () => {
  const session = { user: { id: "u1", username: "jens", role: "admin" } } as unknown as SessionResponse;
  it("swaps the role only for an administrator", () => {
    expect(sessionAsPreviewed(session, "user")?.user.role).toBe("user");
    expect(sessionAsPreviewed(session, null)?.user.role).toBe("admin");
    const operator = { user: { ...session.user, role: "operator" } } as unknown as SessionResponse;
    expect(sessionAsPreviewed(operator, "user")?.user.role).toBe("operator");
    expect(sessionAsPreviewed(null, "user")).toBeNull();
    expect(effectiveRole("admin", "operator")).toBe("operator");
    expect(effectiveRole("user", "operator")).toBe("user");
  });
  it("is read-only: reads and sign-out pass, every change is refused", () => {
    expect(previewAllowsRequest("/movies", undefined, "user")).toBe(true);
    expect(previewAllowsRequest("/movies", "HEAD", "operator")).toBe(true);
    expect(previewAllowsRequest("/auth/logout", "POST", "user")).toBe(true);
    expect(previewAllowsRequest("/search/acquire", "POST", "operator")).toBe(false);
    expect(previewAllowsRequest("/account/home-layout", "put", "user")).toBe(false);
    expect(previewAllowsRequest("/search/acquire", "POST", null)).toBe(true);
  });
});

describe("SN103 read-only role", () => {
  it("hides controls for viewers and disables them for other reasons", () => {
    expect(isReadOnlyRole("user")).toBe(true);
    expect(isReadOnlyRole("operator")).toBe(false);
    expect(mutationControlState("user", true)).toBe("hidden");
    expect(mutationControlState("operator", false)).toBe("disabled");
    expect(mutationControlState("admin", true)).toBe("enabled");
  });
});
