import { englishCatalog, t, type MessageKey } from "../i18n/messages.js";

/**
 * The server speaks in status tokens (`needs_review`, `READY`). A person reads at most a few words.
 * Text that is not a token passes through untouched, so translated labels are never rewritten.
 */
const TOKEN = /^[A-Za-z]+(?:[_-][A-Za-z]+)*$/;

export function statusLabel(value: string): string {
  if (!TOKEN.test(value)) return value;
  const key = `status.${value.toLowerCase().replaceAll("-", "_")}`;
  if (key in englishCatalog) return t(key as MessageKey);
  if (!value.includes("_")) return value;
  const words = value.toLowerCase().replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
