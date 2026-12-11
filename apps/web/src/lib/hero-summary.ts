import { t } from "../i18n/messages.js";

/**
 * FS025: the hero says only what is informative. "1 edition · 1 active file · 2.8 GB" becomes
 * "2.8 GB"; editions and files are counted only when there is more than one of them.
 */
export function heroFileSummary(editions: number, files: number, bytes: number, formatSize: (bytes: number) => string): string | null {
  const parts: string[] = [];
  if (editions > 1) parts.push(`${editions} ${t("detailPage.editions")}`);
  if (files > 1) parts.push(`${files} ${t("detailPage.activeFiles")}`);
  if (bytes > 0) parts.push(formatSize(bytes));
  return parts.length > 0 ? parts.join(" · ") : null;
}
