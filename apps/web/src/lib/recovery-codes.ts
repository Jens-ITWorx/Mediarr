import { t } from "../i18n/messages.js";

/**
 * ST094: recovery codes as a text file the operator keeps offline. The codes are the ones already
 * on screen (shown once after setup or regeneration); the file is built in the browser and never
 * sent anywhere.
 */
export function recoveryCodesText(codes: readonly string[], account: string, createdAt: Date): string {
  return [
    t("st094.fileHeader", { account }),
    t("st094.fileCreated", { date: createdAt.toISOString().slice(0, 10) }),
    t("st094.fileHint"),
    "",
    ...codes,
    "",
  ].join("\n");
}

export function downloadRecoveryCodes(codes: readonly string[], account: string): void {
  const now = new Date();
  const blob = new Blob([recoveryCodesText(codes, account, now)], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `mediarr-recovery-codes-${now.toISOString().slice(0, 10)}.txt`;
  link.click();
  URL.revokeObjectURL(url);
}

/** "7 of 10 unused" when the server reports the set size; just the remaining count otherwise. */
export function recoveryCodesSummary(remaining: number, total: number | undefined): string {
  return total && total >= remaining
    ? t("st094.remainingOfTotal", { remaining, total })
    : String(remaining);
}
