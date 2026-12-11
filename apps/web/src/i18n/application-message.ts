import { englishSuccessMessages, isSuccessMessageKey } from "@mediarr/contracts/success-messages";
import { englishApiMessages, isApiMessageKey } from "@mediarr/contracts/api-messages";
import { t } from "./messages.js";
import { readUiLocale } from "./locale.js";

/** Only authored application descriptors are display text; raw diagnostics remain immutable data. */
export function applicationDisplayMessage(fallback: string, value: unknown): string {
  if (readUiLocale() !== "nl") return fallback;
  if (!value || typeof value !== "object" || Array.isArray(value)) return fallback;
  const descriptor = value as Record<string, unknown>;
  if (Object.keys(descriptor).some((key) => key !== "key" && key !== "params") ||
    typeof descriptor.key !== "string" || descriptor.key.length > 256 || (!isApiMessageKey(descriptor.key) && !isSuccessMessageKey(descriptor.key))) return fallback;
  const params = descriptor.params === undefined ? {} : descriptor.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) return fallback;
  const entries = Object.entries(params);
  if (entries.length > 32 || entries.some(([name, value]) =>
    !/^apiValue\d+$/.test(name) || typeof value !== "string" || value.length > 4096)) return fallback;
  const template = isApiMessageKey(descriptor.key) ? englishApiMessages[descriptor.key] : englishSuccessMessages[descriptor.key];
  const expected = [...template.matchAll(/\{(apiValue\d+)\}/g)].map((match) => match[1]!);
  if (expected.some((name) => !Object.prototype.hasOwnProperty.call(params, name)) ||
    entries.some(([name]) => !expected.includes(name))) return fallback;
  return t(descriptor.key, Object.fromEntries(entries) as Record<string, string>);
}

/** Response text only: callers keep using the original reason for protocol decisions. */
export function applicationReason(value: { reason?: string | null; reasonMessage?: unknown } | null | undefined): string | null {
  return value?.reason == null ? null : applicationDisplayMessage(value.reason, value.reasonMessage);
}
