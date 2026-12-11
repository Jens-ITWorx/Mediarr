import { describe, expect, it } from "vitest";
import { canOfferTakeover, handoffHref, handoffReasonKey, parseHandoff } from "./adoption-handoff.js";

const key = "a".repeat(64);

describe("canOfferTakeover", () => {
  const donor = { ownership: "donor", grabId: null, goneAt: null };
  it("offers a live donor or unknown row to an administrator", () => {
    expect(canOfferTakeover(donor, true)).toBe(true);
    expect(canOfferTakeover({ ...donor, ownership: "unknown" }, true)).toBe(true);
  });
  it("never offers it to others, for Mediarr's own rows or for gone rows", () => {
    expect(canOfferTakeover(donor, false)).toBe(false);
    expect(canOfferTakeover({ ...donor, ownership: "mediarr" }, true)).toBe(false);
    expect(canOfferTakeover({ ...donor, grabId: "g1" }, true)).toBe(false);
    expect(canOfferTakeover({ ...donor, goneAt: "2026-11-10T00:00:00Z" }, true)).toBe(false);
  });
});

describe("parseHandoff", () => {
  it("reads both answers", () => {
    expect(parseHandoff({ eligible: true, observationKey: key })).toEqual({ eligible: true, observationKey: key });
    expect(parseHandoff({ eligible: false, reason: "outside_window" })).toEqual({ eligible: false, reason: "outside_window" });
  });
  it("rejects anything malformed", () => {
    expect(parseHandoff(null)).toBeNull();
    expect(parseHandoff({ eligible: true, observationKey: "not-a-key" })).toBeNull();
    expect(parseHandoff({ eligible: false, reason: "because" })).toBeNull();
    expect(parseHandoff({ eligible: "yes" })).toBeNull();
  });
});

describe("handoffHref", () => {
  it("opens the adoption review on the Migration page", () => {
    expect(handoffHref(key)).toBe(`/migration?adoptionObservation=${key}#download-adoption`);
  });
});

describe("handoffReasonKey", () => {
  it("names every reason", () => {
    expect(handoffReasonKey("owned")).toBe("takeOver.reason.owned");
    expect(handoffReasonKey("gone")).toBe("takeOver.reason.gone");
    expect(handoffReasonKey("client_disabled")).toBe("takeOver.reason.clientDisabled");
    expect(handoffReasonKey("outside_window")).toBe("takeOver.reason.outsideWindow");
    expect(handoffReasonKey("not_found")).toBe("takeOver.reason.notFound");
  });
});
