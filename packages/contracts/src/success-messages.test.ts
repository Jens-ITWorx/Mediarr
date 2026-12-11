import { describe, expect, it } from "vitest";
import { englishSuccessMessages, isSuccessMessageKey, successDescriptor, successMessage, successReason } from "./success-messages.js";

describe("explicit success-message presentation", () => {
  it("recognizes only authored own keys, never an English diagnostic or prototype property", () => {
    expect(isSuccessMessageKey("successMessage.chapters.none")).toBe(true);
    for (const value of ["No chapter timeline to compare.", "__proto__", "constructor", "unknown"])
      expect(isSuccessMessageKey(value)).toBe(false);
  });
  it("inserts opaque values once and retains a portable immutable descriptor", () => {
    const value = 'Provider $& {apiValue1} "Reader"';
    const params = { apiValue0: value, apiValue1: "17" };
    const result = successMessage("successMessage.chapters.refresh", params);
    expect(result.message).toBe(`The chapter timeline ends at ${value}s but the default copy is 17s long; refresh the chapters.`);
    expect(result.displayMessage).toEqual({ key: "successMessage.chapters.refresh", params });
    expect(result.displayMessage?.params).not.toBe(params);
    expect(Object.isFrozen(result.displayMessage)).toBe(true);
    expect(Object.isFrozen(result.displayMessage?.params)).toBe(true);
  });
  it("adds presentation beside the original reason without creating authority fields", () => {
    expect(successReason("successMessage.chapters.none")).toEqual({
      reason: "No chapter timeline to compare.",
      reasonMessage: { key: "successMessage.chapters.none", params: {} },
    });
    expect(successDescriptor("successMessage.authority.audioDenied")?.key).toBe("successMessage.authority.audioDenied");
  });
  it("omits invalid or oversized descriptors while retaining the original rendered text", () => {
    expect(successMessage("successMessage.chapters.refresh", { apiValue0: "12" }).displayMessage).toBeUndefined();
    expect(successMessage("successMessage.chapters.none", { apiValue0: "extra" }).displayMessage).toBeUndefined();
    const value = "x".repeat(4097);
    const result = successMessage("successMessage.cutoff.policyUnreadable", { apiValue0: value });
    expect(result.message).toBe(`The Audio policy could not be read: ${value}`);
    expect(result.displayMessage).toBeUndefined();
  });
  it("uses only bounded portable parameter names in every authored template", () => {
    for (const [key, template] of Object.entries(englishSuccessMessages)) {
      expect(key.length).toBeLessThanOrEqual(200);
      expect([...template.matchAll(/\{([^}]+)\}/g)].every((match) => /^apiValue\d+$/.test(match[1]!))).toBe(true);
    }
  });
});
