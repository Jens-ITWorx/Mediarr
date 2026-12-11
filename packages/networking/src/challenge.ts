/**
 * Browser-check / CAPTCHA page recognition (master TODO 186, owner decision 2026-10-28).
 *
 * Mediarr never solves a challenge: no anti-captcha service is integrated, on purpose. Recognising
 * the page only lets callers stop retrying it and tell the operator what to do (refresh the
 * provider cookie from their own signed-in browser session).
 *
 * Detection is deliberately limited to markers that only real challenge interstitials carry, so an
 * ordinary error page is not misreported. In particular Cloudflare's JavaScript detections inject
 * `/cdn-cgi/challenge-platform/scripts/jsd/main.js` into ordinary pages (including a normal 503
 * maintenance page or a 429): that script is NOT a challenge, and such a page must keep the normal
 * retry/backoff path instead of a long challenge cooldown.
 */

export type ChallengeKind = "cloudflare" | "ddos-guard" | "captcha";

type Headers = Record<string, string | string[] | undefined>;

/** Bytes of a body that are inspected; challenge markers sit in the first few KiB of the page. */
export const CHALLENGE_SCAN_BYTES = 64 * 1024;

/** The Cloudflare challenge configuration object; only challenge interstitials define it. */
const CF_CHALLENGE_OPT = "window._cf_chl_opt";
/** The challenge orchestration path (unlike `/cdn-cgi/challenge-platform/scripts/jsd/`). */
const CF_CHALLENGE_PATH = "/cdn-cgi/challenge-platform/h/";
const CF_CHALLENGE_TITLE = /<title>\s*just a moment\.\.\.\s*<\/title>/;
/** The legacy Cloudflare CAPTCHA block page. */
const CF_ATTENTION_TITLE = /<title>\s*attention required! \| cloudflare\s*<\/title>/;

const DDOS_GUARD_MARKERS = [
  "/.well-known/ddos-guard/check",
  "check.ddos-guard.net",
  "<title>ddos-guard</title>",
];

const CAPTCHA_MARKERS = [
  "hcaptcha.com/1/api.js",
  'class="h-captcha"',
  "google.com/recaptcha/api.js",
  'class="g-recaptcha"',
];

function header(headers: Headers | undefined, name: string): string {
  const value = headers?.[name];
  return (Array.isArray(value) ? value.join(",") : (value ?? "")).toLowerCase();
}

/**
 * Classifies a response as a browser check.
 *
 * - `cf-mitigated: challenge` is authoritative on any status.
 * - Body markers count only on the statuses challenges are served with (403/429/503).
 * - A 2xx counts only with the strong Cloudflare interstitial markers (`window._cf_chl_opt`, or the
 *   challenge title together with the `/cdn-cgi/challenge-platform/h/` orchestration path): some
 *   providers answer a JSON request with a 200 interstitial. Generic CAPTCHA widgets on a 2xx page
 *   are ordinary content (a login form) and never a challenge.
 */
export function detectChallenge(input: {
  status?: number | undefined;
  headers?: Headers | undefined;
  body?: string | Buffer | undefined;
}): ChallengeKind | null {
  if (header(input.headers, "cf-mitigated").includes("challenge")) return "cloudflare";
  const raw = input.body;
  if (raw === undefined || raw.length === 0) return null;
  const status = input.status ?? 200;
  const blocking = status === 403 || status === 429 || status === 503;
  const success = status >= 200 && status < 300;
  if (!blocking && !success) return null;
  const text = (
    typeof raw === "string"
      ? raw.slice(0, CHALLENGE_SCAN_BYTES)
      : raw.subarray(0, CHALLENGE_SCAN_BYTES).toString("utf8")
  ).toLowerCase();

  const cfOpt = text.includes(CF_CHALLENGE_OPT);
  const cfTitle = CF_CHALLENGE_TITLE.test(text);
  const cfPath = text.includes(CF_CHALLENGE_PATH);
  if (cfOpt || (cfTitle && cfPath)) return "cloudflare";
  if (!blocking) return null;

  if (cfTitle || CF_ATTENTION_TITLE.test(text)) return "cloudflare";
  if (DDOS_GUARD_MARKERS.some((marker) => text.includes(marker))) return "ddos-guard";
  if (CAPTCHA_MARKERS.some((marker) => text.includes(marker))) return "captcha";
  if (/<title>[^<]*captcha[^<]*<\/title>/.test(text)) return "captcha";
  return null;
}
