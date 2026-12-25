import { readUiLocale, type UiLocale } from "../i18n/locale.js";

const en = {
  "title": "Latest confirmation",
  "summary": "An acknowledgment does not mean the media is available. Nothing is retried automatically.",
  "acknowledged": "Acknowledged",
  "unknown": "Outcome unknown",
  "refused": "Refused",
  "not-started": "Not started",
  "uncertain": "Refreshing the list cannot establish an unknown outcome for this attempt. Do not send it again based on missing or pending entries.",
  "refresh": "Refresh proposal list",
} as const;

const nl = {
  "title": "Laatste bevestiging",
  "summary": "Een bevestiging betekent niet dat de media beschikbaar zijn. Niets wordt automatisch herhaald.",
  "acknowledged": "Bevestigd",
  "unknown": "Uitkomst onbekend",
  "refused": "Geweigerd",
  "not-started": "Niet gestart",
  "uncertain": "De lijst verversen bewijst niet wat deze poging deed. Verzend de actie niet opnieuw op basis van een ontbrekend of nog wachtend voorstel.",
  "refresh": "Lijst met voorstellen verversen",
} as const;

type ReceiptText = keyof typeof en;
const labels: Record<UiLocale, Record<ReceiptText, string>> = { en, nl };

/** Read the same locale preference as the main UI, without changing its catalog. */
export function receiptText(key: ReceiptText): string {
  return labels[readUiLocale()][key];
}
