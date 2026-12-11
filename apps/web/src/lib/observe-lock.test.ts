import { describe, expect, it } from "vitest";
import { isObserveReason, observeLockTooltip } from "./observe-lock.js";

const WHERE = "Observeren regel je op de pagina Migratie.";

describe("VI122 observe lock", () => {
  it("recognises Observe reasons in English, Dutch and the raw profile", () => {
    expect(isObserveReason("Observe denies changes")).toBe(true);
    expect(isObserveReason("Observeren blokkeert deze wijziging.")).toBe(true);
    expect(isObserveReason("niet-Observerenstatus vereist")).toBe(true);
    expect(isObserveReason("SHADOW_OBSERVE denies effectful controls")).toBe(true);
  });
  it("leaves other reasons alone", () => {
    expect(isObserveReason("Cancellation is already requested")).toBe(false);
    expect(isObserveReason("Observed 3 times")).toBe(false);
    expect(isObserveReason(undefined)).toBe(false);
    expect(observeLockTooltip("Go online first", WHERE)).toBe("Go online first");
    expect(observeLockTooltip(undefined, WHERE)).toBeUndefined();
  });
  it("adds the mode pointer once", () => {
    const once = observeLockTooltip("Observeren blokkeert deze wijziging.", WHERE);
    expect(once).toBe(`Observeren blokkeert deze wijziging. ${WHERE}`);
    expect(observeLockTooltip(once, WHERE)).toBe(once);
  });
});
