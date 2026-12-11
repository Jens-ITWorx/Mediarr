import { t } from "../i18n/messages.js";

/** FS067 — one line on whether the current file meets its version's quality cutoff. */
export function cutoffLabel(cutoff: { quality: string; met: boolean; upgradesAllowed: boolean }): string {
  if (cutoff.met) return t("cutoff.met", { quality: cutoff.quality });
  if (!cutoff.upgradesAllowed) return t("cutoff.belowNoUpgrades", { quality: cutoff.quality });
  return t("cutoff.upgradePossible", { quality: cutoff.quality });
}
