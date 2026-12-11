/**
 * OM115: a creator source's extractor error in plain language. yt-dlp failures arrive as raw
 * stderr; this names the cause a person can act on. Anything not recognised stays "unknown" and the
 * raw text remains available under the technical details — a guess is never shown as the cause.
 */
export type ExtractorFailureKind =
  | "missing"
  | "blocked"
  | "rateLimited"
  | "unavailable"
  | "network"
  | "outdated"
  | "unknown";

const RULES: readonly [ExtractorFailureKind, RegExp][] = [
  ["missing", /\bENOENT\b|yt-dlp: not found|command not found/i],
  ["rateLimited", /\b429\b|too many requests|rate[- ]?limit/i],
  ["blocked", /sign in to confirm|not a bot|\b403\b|forbidden|captcha|blocked/i],
  ["unavailable", /private video|video unavailable|has been removed|account (?:has been )?terminated|this channel does not exist|\b404\b|not available in your country/i],
  ["network", /ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|timed? ?out|network is unreachable|getaddrinfo/i],
  ["outdated", /unsupported url|please update|nsig extraction failed|unable to extract|signature extraction/i],
];

export function extractorFailureKind(lastError: string | null | undefined): ExtractorFailureKind | null {
  if (typeof lastError !== "string" || !lastError.trim()) return null;
  for (const [kind, pattern] of RULES) if (pattern.test(lastError)) return kind;
  return "unknown";
}
