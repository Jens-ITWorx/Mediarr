import { t } from "../i18n/messages.js";
import { formatDate } from "./format.js";

/** OP088: how long a manual block lasts — always, or a temporary 30 days. */
export type BlockDuration = "always" | "30";

export const BLOCK_DURATIONS: readonly BlockDuration[] = ["always", "30"];

export function blockDurationLabel(duration: BlockDuration): string {
  return duration === "always" ? t("blocklistExpiry.always") : t("blocklistExpiry.days", { count: 30 });
}

/** The request field for a block of this duration (absent for "always"). */
export function blockDurationBody(duration: BlockDuration): { expiresInDays?: number } {
  return duration === "always" ? {} : { expiresInDays: Number(duration) };
}

/** "Expires 10 Dec 2026" for a temporary block; null for a block until removed. */
export function blockExpiryText(expiresAt: string | null | undefined): string | null {
  if (!expiresAt || !Number.isFinite(Date.parse(expiresAt))) return null;
  return t("blocklistExpiry.expires", { date: formatDate(expiresAt) });
}
