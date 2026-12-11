import { t } from "../i18n/messages.js";

/**
 * ST011: what to say about a pasted key or password. Leading or trailing spaces and line breaks
 * are the classic copy mistakes that make a valid key fail; Mediarr names them instead of
 * silently trimming, because a secret is never changed behind the person's back.
 */
export function secretPasteWarning(pasted: string): string | null {
  if (!pasted) return null;
  if (/[\r\n]/.test(pasted)) return t("secretInput.pasteLineBreak");
  if (pasted !== pasted.trim()) return t("secretInput.pasteSpaces");
  if (pasted.length > 512) return t("secretInput.pasteLong", { length: pasted.length });
  return null;
}
