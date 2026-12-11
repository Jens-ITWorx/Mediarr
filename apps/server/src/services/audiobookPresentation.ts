import type { ApiMessageDescriptor, LocalizedApplicationMessage } from "@mediarr/contracts/core";
import { isSuccessMessageKey, successDescriptor } from "@mediarr/contracts/success-messages";
import type { AudiobookCutoffEvaluation } from "@mediarr/audiobooks";

/** Presentation derived from semantic evidence, never from English diagnostic text. */
export function audiobookCutoffReasonMessage(
  value: AudiobookCutoffEvaluation,
  unavailableMessage?: ApiMessageDescriptor
): ApiMessageDescriptor | undefined {
  if (value.state === "unavailable") return unavailableMessage;
  if (value.state === "not_applicable") return successDescriptor("successMessage.cutoff.noCopy");
  if (value.state === "unknown")
    return successDescriptor(value.target ? "successMessage.cutoff.unknownCodec" : "successMessage.cutoff.invalidPolicy");
  const target = value.target;
  if (!target) return undefined;
  const variant = `${target.tier}${target.codec ? "Codec" : "Any"}`;
  let key: string;
  let params: Record<string, string>;
  if (value.state === "met" || value.state === "upgrades_disabled") {
    key = `successMessage.cutoff.${value.state === "met" ? "met" : "upgradesDisabled"}.${variant}`;
    params = target.codec ? { apiValue0: target.codec.toUpperCase() } : {};
  } else {
    const current = value.representations.find((entry) => entry.id === value.currentRepresentationId) ?? value.representations[0];
    if (!current?.codec || current.tier === "unknown") return undefined;
    key = `successMessage.cutoff.unmet.${current.tier}.${variant}`;
    params = { apiValue0: current.codec.toUpperCase(), ...(target.codec ? { apiValue1: target.codec.toUpperCase() } : {}) };
  }
  return isSuccessMessageKey(key) ? successDescriptor(key, params) : undefined;
}

const noUpgradeMessages = {
  "successMessage.cutoff.noCopy": "successMessage.wish.noUpgrade.noCopy",
  "successMessage.cutoff.invalidPolicy": "successMessage.wish.noUpgrade.invalidPolicy",
  "successMessage.cutoff.unknownCodec": "successMessage.wish.noUpgrade.unknownCodec",
  "successMessage.cutoff.snapshotUnavailable": "successMessage.wish.noUpgrade.snapshotUnavailable",
  "successMessage.cutoff.policyUnreadable": "successMessage.wish.noUpgrade.policyUnreadable",
  "successMessage.cutoff.policyUnknownError": "successMessage.wish.noUpgrade.policyUnknownError",
  "successMessage.cutoff.met.losslessAny": "successMessage.wish.noUpgrade.met.losslessAny",
  "successMessage.cutoff.upgradesDisabled.losslessAny": "successMessage.wish.noUpgrade.upgradesDisabled.losslessAny",
  "successMessage.cutoff.unmet.lossless.losslessAny": "successMessage.wish.noUpgrade.unmet.lossless.losslessAny",
  "successMessage.cutoff.unmet.lossy.losslessAny": "successMessage.wish.noUpgrade.unmet.lossy.losslessAny",
  "successMessage.cutoff.met.losslessCodec": "successMessage.wish.noUpgrade.met.losslessCodec",
  "successMessage.cutoff.upgradesDisabled.losslessCodec": "successMessage.wish.noUpgrade.upgradesDisabled.losslessCodec",
  "successMessage.cutoff.unmet.lossless.losslessCodec": "successMessage.wish.noUpgrade.unmet.lossless.losslessCodec",
  "successMessage.cutoff.unmet.lossy.losslessCodec": "successMessage.wish.noUpgrade.unmet.lossy.losslessCodec",
  "successMessage.cutoff.met.lossyAny": "successMessage.wish.noUpgrade.met.lossyAny",
  "successMessage.cutoff.upgradesDisabled.lossyAny": "successMessage.wish.noUpgrade.upgradesDisabled.lossyAny",
  "successMessage.cutoff.unmet.lossless.lossyAny": "successMessage.wish.noUpgrade.unmet.lossless.lossyAny",
  "successMessage.cutoff.unmet.lossy.lossyAny": "successMessage.wish.noUpgrade.unmet.lossy.lossyAny",
  "successMessage.cutoff.met.lossyCodec": "successMessage.wish.noUpgrade.met.lossyCodec",
  "successMessage.cutoff.upgradesDisabled.lossyCodec": "successMessage.wish.noUpgrade.upgradesDisabled.lossyCodec",
  "successMessage.cutoff.unmet.lossless.lossyCodec": "successMessage.wish.noUpgrade.unmet.lossless.lossyCodec",
  "successMessage.cutoff.unmet.lossy.lossyCodec": "successMessage.wish.noUpgrade.unmet.lossy.lossyCodec"
} as const;

/** Whole authored variants avoid inserting translated application prose as an opaque value. */
export function audiobookNoUpgradeMessage(reason: string, descriptor?: ApiMessageDescriptor): LocalizedApplicationMessage {
  const message = `No upgrade is wanted: ${reason}`;
  if (!descriptor || !Object.prototype.hasOwnProperty.call(noUpgradeMessages, descriptor.key)) return { message };
  const key = noUpgradeMessages[descriptor.key as keyof typeof noUpgradeMessages];
  return { message, displayMessage: successDescriptor(key, descriptor.params ?? {}) };
}
