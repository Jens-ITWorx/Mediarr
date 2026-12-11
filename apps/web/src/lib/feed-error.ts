/**
 * OM076 — a feed error in plain words with the next step. The server stores a safe classification
 * (never the transport error); this reads the HTTP status or the kind out of it so the page can say
 * "the feed moved or was removed: update the feed URL" instead of showing a bare error string.
 */
export type FeedErrorKind = "moved" | "auth" | "server" | "unreachable" | "invalid" | "other";

export interface FeedErrorExplanation {
  kind: FeedErrorKind;
  status: number | null;
  /** the most useful button first */
  nextStep: "updateUrl" | "updateAuth" | "retry";
}

export function explainFeedError(message: string | null | undefined): FeedErrorExplanation | null {
  if (!message) return null;
  const status = /\b(?:HTTP|status)\s*(\d{3})\b/i.exec(message)?.[1];
  const code = status ? Number(status) : null;
  const text = message.toLowerCase();
  if (code === 401 || code === 403 || /unauthori[sz]ed|forbidden|credential|password/.test(text))
    return { kind: "auth", status: code, nextStep: "updateAuth" };
  if (code === 404 || code === 410 || /not found|gone|moved/.test(text))
    return { kind: "moved", status: code, nextStep: "updateUrl" };
  if (code !== null && code >= 500) return { kind: "server", status: code, nextStep: "retry" };
  if (/timeout|timed out|unreachable|dns|refused|network|reset/.test(text))
    return { kind: "unreachable", status: code, nextStep: "retry" };
  if (/parse|xml|rss|invalid|not a (podcast|feed)|malformed/.test(text))
    return { kind: "invalid", status: code, nextStep: "updateUrl" };
  return { kind: "other", status: code, nextStep: "retry" };
}
