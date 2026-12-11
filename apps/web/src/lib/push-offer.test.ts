import { describe, expect, it } from "vitest";
import { shouldOfferPush } from "./push-offer.js";

describe("push offer after the first add (MA010)", () => {
  const base = { supported: true, permission: "default", offered: false, canConfigure: true };
  it("offers once, when the choice is still open", () => {
    expect(shouldOfferPush(base)).toBe(true);
    expect(shouldOfferPush({ ...base, offered: true })).toBe(false);
    expect(shouldOfferPush({ ...base, permission: "granted" })).toBe(false);
    expect(shouldOfferPush({ ...base, permission: "denied" })).toBe(false);
    expect(shouldOfferPush({ ...base, supported: false })).toBe(false);
    expect(shouldOfferPush({ ...base, canConfigure: false })).toBe(false);
  });
});