import type { FastifyInstance } from "fastify";
import { ARTWORK_BROWSER_CACHE } from "../routes/artwork.js";

/**
 * Security headers, including a real Content-Security-Policy (§22–§24).
 *
 * The policy is strict because the frontend earns it: the production build emits NO inline
 * `<script>` and no inline `<style>` element — everything is an external asset — so `script-src`
 * needs neither `unsafe-inline` nor `unsafe-eval`, which are the two directives that make most CSPs
 * decorative.
 *
 * ONE relaxation is required and is deliberately scoped as narrowly as CSP allows:
 * `style-src-attr 'unsafe-inline'`. React renders `style={{…}}` as inline style ATTRIBUTES, which
 * this application uses for genuinely dynamic geometry — the Workbench's virtualized-list spacer
 * heights and the MFA QR canvas size — values that cannot live in a stylesheet because they are
 * computed per render. Using `style-src-attr` rather than a blanket `style-src 'unsafe-inline'`
 * keeps inline `<style>` ELEMENTS blocked, which is where injected CSS attacks actually live.
 *
 * `connect-src 'self'` is sufficient because the browser only ever talks to this origin: the API and
 * the SSE stream are same-origin, and all outbound integration traffic happens server-side through
 * the SafeHttpClient.
 */

export interface SecurityHeaderOptions {
  /**
   * Send HSTS. Only true for an HTTPS deployment — sending it over plain HTTP would either be
   * ignored or, worse, pin a LAN host to a scheme it does not serve.
   */
  https: boolean;
  /** report-only is useful when rolling the policy out against an unfamiliar deployment */
  reportOnly?: boolean;
}

/** The directives, in one place, so a test can assert the exact policy rather than a substring. */
export function contentSecurityPolicy(
  options: Pick<SecurityHeaderOptions, "https">
): Record<string, string[]> {
  const directives: Record<string, string[]> = {
    // nothing is allowed by default; every capability below is granted explicitly
    "default-src": ["'none'"],
    "script-src": ["'self'"],
    // inline <style> elements stay blocked; only style ATTRIBUTES are permitted (see above)
    "style-src": ["'self'"],
    "style-src-attr": ["'unsafe-inline'"],
    // data: covers the locally generated QR canvas and inlined icons; no remote image hosts
    "img-src": ["'self'", "data:", "blob:"],
    "font-src": ["'self'", "data:"],
    // same-origin API + EventSource only; integrations are server-side
    "connect-src": ["'self'"],
    "manifest-src": ["'self'"],
    // Explicit bounded local audio inspection uses a short-lived in-memory PCM Blob.
    "media-src": ["'self'", "blob:"],
    "worker-src": ["'self'", "blob:"],
    // clickjacking protection — supersedes X-Frame-Options
    "frame-ancestors": ["'none'"],
    "frame-src": ["'none'"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
  };

  // On a plain-HTTP LAN deployment this directive upgrades same-origin JS and CSS asset requests
  // to HTTPS as well. Port 9494 does not terminate TLS, so the browser cannot load the application
  // bundle and the SPA remains an empty #root. HTTPS deployments still receive the hardening.
  if (options.https) {
    directives["upgrade-insecure-requests"] = [];
  }

  return directives;
}

export function serializeCsp(directives: Record<string, string[]>): string {
  return Object.entries(directives)
    .map(([name, values]) => (values.length > 0 ? `${name} ${values.join(" ")}` : name))
    .join("; ");
}

export function registerSecurityHeaders(
  app: FastifyInstance,
  options: SecurityHeaderOptions
): void {
  const csp = serializeCsp(contentSecurityPolicy({ https: options.https }));
  const cspHeader = options.reportOnly
    ? "content-security-policy-report-only"
    : "content-security-policy";

  const privateArtwork = (method: string, url: string, status: number, cacheControl: unknown) =>
    method === "GET" &&
    (status === 200 || status === 304) &&
    /^\/api\/v1\/artwork\/(poster|backdrop)\/[^/?]+(\?|$)/.test(url) &&
    cacheControl === ARTWORK_BROWSER_CACHE;

  app.addHook("onSend", async (req, reply, payload) => {
    reply.header(cspHeader, csp);
    // MIME-sniffing turns a user-supplied file into a script; never allow it
    reply.header("x-content-type-options", "nosniff");
    // never leak a media path or a token-bearing URL to a third party via Referer
    reply.header("referrer-policy", "no-referrer");
    // this application needs none of these device capabilities, except the camera for its own
    // pages (MA075: scanning a book's ISBN barcode, only after the user taps Scan); no embedded or
    // third-party document may ever use it (owner decision 2026-11-11, DECISION_LOG)
    reply.header(
      "permissions-policy",
      "camera=(self), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()"
    );
    // defence in depth for browsers that predate frame-ancestors
    reply.header("x-frame-options", "DENY");
    // HSTS only over HTTPS — sending it on a plain-HTTP LAN deployment would be wrong
    if (options.https) {
      reply.header("strict-transport-security", "max-age=31536000; includeSubDomains");
    }
    // API responses can carry library contents and account state; never let a shared cache keep them.
    // One exception (owner decision 2026-11-05): non-Adult poster and backdrop images may stay in
    // this browser's private cache, so a library does not download every poster again on each visit.
    if (req.url.startsWith("/api/") || req.url.startsWith("/compat/")) {
      if (!privateArtwork(req.method, req.url, reply.statusCode, reply.getHeader("cache-control")))
        reply.header("cache-control", "no-store");
    }
    return payload;
  });
}
