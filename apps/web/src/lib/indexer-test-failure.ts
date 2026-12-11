import { t, type MessageKey } from "../i18n/messages.js";

export type IndexerFailureKind = "auth" | "challenge" | "timeout" | "dns" | "refused" | "rateLimit" | "other";

export interface IndexerFailureView {
  kind: IndexerFailureKind;
  /** What kind of failure this is, in a few words. */
  label: string;
  /** The one fix to offer: which part of the indexer settings to open, or null when none helps. */
  fix: string | null;
}

const LABEL: Record<IndexerFailureKind, MessageKey> = {
  auth: "indexerFailure.auth",
  challenge: "indexerFailure.challenge",
  timeout: "indexerFailure.timeout",
  dns: "indexerFailure.dns",
  refused: "indexerFailure.refused",
  rateLimit: "indexerFailure.rateLimit",
  other: "indexerFailure.other",
};
const FIX: Partial<Record<IndexerFailureKind, MessageKey>> = {
  auth: "indexerFailure.fix.key",
  challenge: "indexerFailure.fix.flaresolverr",
  timeout: "indexerFailure.fix.timeout",
  dns: "indexerFailure.fix.address",
  refused: "indexerFailure.fix.address",
};

/** ST048: a failed indexer test named by type, with the fix that belongs to it. */
export function classifyIndexerFailure(message: string | null | undefined): IndexerFailureView {
  const text = message ?? "";
  const kind: IndexerFailureKind =
    /cloudflare|challenge|captcha|flaresolverr|just a moment/i.test(text)
      ? "challenge"
      : /authenticat|unauthori[sz]ed|forbidden|api ?key|HTTP 40[13]\b|\b40[13]\b/i.test(text)
        ? "auth"
        : /rate limit|request limit|HTTP 429|\b429\b/i.test(text)
          ? "rateLimit"
          : /ETIMEDOUT|timed? ?out|timeout|aborted/i.test(text)
            ? "timeout"
            : /ENOTFOUND|EAI_AGAIN|getaddrinfo|resolve/i.test(text)
              ? "dns"
              : /ECONNREFUSED|connection refused|ECONNRESET/i.test(text)
                ? "refused"
                : "other";
  const fix = FIX[kind];
  return { kind, label: t(LABEL[kind]), fix: fix ? t(fix) : null };
}
