import { expect, it } from "vitest";
import { successMessage, type SuccessMessageKey } from "@mediarr/contracts/success-messages";
import { renameRemainsMessage, renameRequiresMessage, effectAdmissionMessage } from "./runtimePresentation.js";

it("uses whole effect admission variants only for authored decisions and preserves raw diagnostics", () => {
  const job = 'Job $& {apiValue0} "Provider"';
  const guard = successMessage("successMessage.guard.acquire.paused");
  const result = effectAdmissionMessage("ACQUISITION", job, { mode: "paused", reason: guard.message, reasonMessage: guard.displayMessage });
  expect(result.message).toBe(`effect ACQUISITION ("${job}") denied at admission in paused mode: ${guard.message}`);
  expect(result.displayMessage?.params).toEqual({ apiValue0: job });
  expect(successMessage(result.displayMessage!.key as SuccessMessageKey, result.displayMessage!.params).message).toBe(result.message);
  expect(effectAdmissionMessage("CustomEffect", job, { mode: "ProviderMode", reason: "Provider diagnostic" })).toEqual({
    message: `effect CustomEffect ("${job}") denied at admission in ProviderMode mode: Provider diagnostic`,
  });
});

it("authors whole recovery requirements without putting English action labels into parameters", () => {
  for (const metadata of [true, false]) {
    const id = "Plan $& {apiValue0}";
    const value = renameRequiresMessage(id, metadata);
    expect(value.message).toBe(`Rename ${id} requires ${metadata ? "metadata recovery" : "journal review"}.`);
    expect(value.displayMessage?.params).toEqual({ apiValue0: id });
  }
});

it("authors every known rename status and preserves a future opaque status verbatim", () => {
  for (const status of ["planned", "executing", "metadata_pending", "completed", "needs_review", "cancelled"]) {
    const value = renameRemainsMessage("plan", status);
    expect(value.message).toBe(`Rename plan remains ${status}; review current evidence.`);
    expect(successMessage(value.displayMessage!.key as SuccessMessageKey, value.displayMessage!.params).message).toBe(value.message);
  }
  expect(renameRemainsMessage("plan", "ProviderFuture")).toEqual({ message: "Rename plan remains ProviderFuture; review current evidence." });
});
