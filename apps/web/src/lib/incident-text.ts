import { t, type MessageKey } from "../i18n/messages.js";

const KINDS = [
  "periodical-archive-policy-held",
  "periodical-retention-policy-held",
  "periodical-archive-review",
  "download-stalled",
  "download-failed",
  "download-reconciliation",
  "import-failed",
  "import-reconciliation",
  "unpack-reconciliation",
  "unsafe-archive",
  "integration",
  "metadata-provider",
  "metadata-provider-credential-rejected",
  "series-identity-review",
  "source-sync-failed",
  "music-disc-folders-held",
  "metadata-provider-missing",
  "backup-offsite-failed",
] as const;
type Kind = (typeof KINDS)[number];

/**
 * What an incident is and what to do about it, in the reader's language. Null for a kind this
 * version does not know; the caller then shows the server's own text.
 */
export function incidentText(kind: string): { what: string; next: string } | null {
  if (!(KINDS as readonly string[]).includes(kind)) return null;
  return {
    what: t(`incident.${kind as Kind}.what` satisfies MessageKey),
    next: t(`incident.${kind as Kind}.next` satisfies MessageKey),
  };
}
