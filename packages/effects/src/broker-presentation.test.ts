import { expect, it, vi } from "vitest";
import { successDescriptor } from "@mediarr/contracts/success-messages";
import { EffectBroker, EffectDeniedError } from "./broker.js";
import { assertCapability } from "./capability.js";

it("forwards denial presentation once while preserving the raw decision and refusing a capability", async () => {
  const reasonMessage = successDescriptor("successMessage.guard.observe");
  const decision = Object.freeze({ allowed: false, planOnly: true, reason: "Raw decision $& {apiValue0}", mode: "normal", reasonMessage });
  const authorize = vi.fn(async () => decision);
  const result = await new EffectBroker({ authorize }).authorize("FILESYSTEM_DESTRUCTIVE", "fixture.op");
  expect(authorize).toHaveBeenCalledExactlyOnceWith("fixture.op", "destructive");
  expect(result).toEqual({ granted: false, planOnly: true, reason: decision.reason, mode: "normal", reasonMessage });
  expect("capability" in result).toBe(false);
  expect(decision.reason).toBe("Raw decision $& {apiValue0}");
});

it("retains raw EffectDeniedError text and carries optional display metadata", async () => {
  const reasonMessage = successDescriptor("successMessage.guard.acquire.paused");
  const broker = new EffectBroker({ authorize: async () => ({ allowed: false, planOnly: false, reason: "paused mode — new acquisition suppressed", mode: "paused", reasonMessage }) });
  const error = await broker.require("ACQUISITION", "fixture.op").catch((value: unknown) => value);
  expect(error).toBeInstanceOf(EffectDeniedError);
  expect(error).toMatchObject({ message: 'effect ACQUISITION "fixture.op" denied in paused mode: paused mode — new acquisition suppressed', reasonMessage, mode: "paused", planOnly: false });
});

it("keeps successful capability grants unchanged despite presentation on the guard decision", async () => {
  const broker = new EffectBroker({ authorize: async () => ({ allowed: true, planOnly: false, reason: "allowed", mode: "normal", reasonMessage: successDescriptor("successMessage.guard.allowed") }) });
  const result = await broker.authorize("ACQUISITION", "fixture.op");
  expect(result.granted).toBe(true);
  if (!result.granted) throw new Error("Expected capability");
  expect(() => assertCapability(result.capability, "ACQUISITION", "fixture.op")).not.toThrow();
  expect("reasonMessage" in result).toBe(false);
});
