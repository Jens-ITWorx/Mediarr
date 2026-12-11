import { t } from "../i18n/messages.js";

export interface IndexerSilenceInput {
  enabled: boolean;
  searches24h: number;
  contribution?: { windowDays: number; grabs: number } | undefined;
}

/**
 * FE074: an indexer that keeps answering searches but contributes nothing. A finding is stated only
 * when the evidence proves it (enabled, searched in the last 24 h, a contribution window that counted
 * zero grabs). Missing or malformed evidence returns null, never "this indexer is fine".
 */
export function indexerSilence(indexer: IndexerSilenceInput): { windowDays: number; searches24h: number } | null {
  const c = indexer.contribution;
  if (!indexer.enabled || !c) return null;
  if (!Number.isSafeInteger(indexer.searches24h) || indexer.searches24h <= 0) return null;
  if (!Number.isSafeInteger(c.windowDays) || c.windowDays <= 0 || c.grabs !== 0) return null;
  return { windowDays: c.windowDays, searches24h: indexer.searches24h };
}

export function indexerSilenceText(silence: { windowDays: number; searches24h: number }): string {
  return t("indexers.silent", { windowDays: silence.windowDays, searches: silence.searches24h });
}
