import { expect, it } from "vitest";
import { evaluateAudiobookCutoff } from "@mediarr/audiobooks";
import { englishSuccessMessages, successMessage } from "@mediarr/contracts/success-messages";
import { audiobookCutoffReasonMessage, audiobookNoUpgradeMessage } from "./audiobookPresentation.js";

it("uses whole nested cutoff variants while leaving unknown diagnostics opaque", () => {
  const reason = successMessage("successMessage.cutoff.met.losslessCodec", { apiValue0: "FLAC $& {apiValue0}" });
  const denial = audiobookNoUpgradeMessage(reason.message, reason.displayMessage);
  expect(denial.message).toBe(`No upgrade is wanted: ${reason.message}`);
  expect(denial.displayMessage).toEqual({ key: "successMessage.wish.noUpgrade.met.losslessCodec", params: { apiValue0: "FLAC $& {apiValue0}" } });
  expect(audiobookNoUpgradeMessage("Opaque provider diagnostic")).toEqual({ message: "No upgrade is wanted: Opaque provider diagnostic" });
});

it("describes every cutoff state from semantic evidence while retaining exact original English", () => {
  for (const tier of ["lossless", "lossy"] as const) for (const codec of [undefined, tier === "lossless" ? "flac" : "mp3"] as const) {
    for (const container of ["flac", "mp3", "aac", null] as const) for (const upgradesAllowed of [true, false]) {
      const target = { version: 1, tier, ...(codec ? { codec } : {}) };
      const value = evaluateAudiobookCutoff({ target, upgradesAllowed, representations: [{ id: "copy", status: "filled", container, isDefault: true }] });
      const before = structuredClone(value);
      const descriptor = audiobookCutoffReasonMessage(value);
      expect(descriptor).toBeDefined();
      const template = englishSuccessMessages[descriptor!.key as keyof typeof englishSuccessMessages];
      const rendered = template.replace(/\{(apiValue\d+)\}/g, (_, name: string) => descriptor!.params![name]!);
      expect(rendered).toBe(value.reason);
      expect(value).toEqual(before);
    }
  }
  for (const value of [
    evaluateAudiobookCutoff({ target: null, upgradesAllowed: true, representations: [] }),
    evaluateAudiobookCutoff({ target: null, upgradesAllowed: true, representations: [{ id: "copy", status: "filled", container: "flac", isDefault: true }] }),
  ]) {
    const descriptor = audiobookCutoffReasonMessage(value)!;
    expect(englishSuccessMessages[descriptor.key as keyof typeof englishSuccessMessages]).toBe(value.reason);
  }
});

it("never guesses an unavailable diagnostic from its text", () => {
  const value = evaluateAudiobookCutoff({ target: null, upgradesAllowed: false, representations: [], unavailable: "Provider $& {unknown}" });
  expect(audiobookCutoffReasonMessage(value)).toBeUndefined();
  const descriptor = successMessage("successMessage.cutoff.policyUnreadable", { apiValue0: "Provider $& {unknown}" }).displayMessage;
  expect(audiobookCutoffReasonMessage(value, descriptor)).toBe(descriptor);
  expect(value.reason).toBe("Provider $& {unknown}");
});
