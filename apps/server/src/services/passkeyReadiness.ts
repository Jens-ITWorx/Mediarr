import { isIP } from "node:net";

/**
 * P0B — passkey / WebAuthn readiness diagnostics. Browsers bind a passkey to an exact origin and a
 * relying-party id (a DNS hostname, never an IP) and only allow the ceremony in a secure context
 * (HTTPS, or plain HTTP on `localhost`). A plain-HTTP LAN install therefore cannot register Windows
 * Hello, Touch ID or a security key — and the failure must be explained before the operator clicks,
 * not after a cryptic browser error. Every check names the one thing that would go wrong and the
 * exact remedy; a `ready` verdict is only given when nothing is BLOCKED.
 */

export type ReadinessLevel = "READY" | "WARNING" | "BLOCKED";

export interface ReadinessCheck {
  id: string;
  level: ReadinessLevel;
  title: string;
  detail: string;
  remedy?: string;
}

export interface ReadinessInput {
  /** canonical origin from MEDIARR_PUBLIC_URL, when configured */
  publicUrl: string | null;
  /** browser Origin header of the request, when present */
  requestOrigin: string | null;
  /** Host header */
  requestHost: string | null;
  /** effective protocol Fastify derived (respects trusted proxies) */
  requestProtocol: string;
  /** whether forwarded headers were present on the request */
  forwardedHeaders: { proto: string | null; for: string | null; host: string | null };
  trustedProxies: boolean | string[];
  secureCookies: boolean;
  oidcConfigured: boolean;
}

export interface ReadinessReport {
  verdict: "ready" | "not_ready";
  rpId: string | null;
  expectedOrigin: string | null;
  requestOrigin: string | null;
  oidcRedirectUri: string | null;
  checks: ReadinessCheck[];
}

export function passkeyReadiness(input: ReadinessInput): ReadinessReport {
  const checks: ReadinessCheck[] = [];
  const request =
    parseOrigin(input.requestOrigin) ?? originFromHost(input.requestProtocol, input.requestHost);
  const canonical = input.publicUrl ? parseOrigin(input.publicUrl) : request;
  const rpId = canonical?.hostname ?? null;
  const expectedOrigin = canonical?.origin ?? null;

  // 1. public URL pinned?
  if (input.publicUrl) {
    checks.push({
      id: "public-url",
      level: "READY",
      title: "Public origin is pinned",
      detail: `MEDIARR_PUBLIC_URL = ${input.publicUrl}; relying-party id "${rpId}".`,
    });
  } else {
    checks.push({
      id: "public-url",
      level: request && isSecure(request) && isIP(request.hostname) === 0 ? "WARNING" : "BLOCKED",
      title: "No public origin configured",
      detail:
        "Without MEDIARR_PUBLIC_URL every request origin is accepted as the relying party, so the same passkey can end up bound to whichever hostname a browser used first.",
      remedy: "Set MEDIARR_PUBLIC_URL to the exact https://hostname[:port] you open Mediarr with.",
    });
  }

  // 2. secure context (HTTPS, or localhost)
  if (!canonical) {
    checks.push({
      id: "secure-context",
      level: "BLOCKED",
      title: "Origin unknown",
      detail: "The request carried neither a browser Origin nor a usable Host header.",
      remedy:
        "Open Mediarr in a browser through its hostname; if a proxy strips headers, keep Host and Origin intact.",
    });
  } else if (isSecure(canonical)) {
    checks.push({
      id: "secure-context",
      level: "READY",
      title: "Secure context",
      detail: `${canonical.origin} is ${canonical.protocol === "https:" ? "HTTPS" : "localhost"}; browsers allow WebAuthn here.`,
    });
  } else {
    checks.push({
      id: "secure-context",
      level: "BLOCKED",
      title: "Not a secure context",
      detail: `${canonical.origin} is plain HTTP on a non-localhost host; browsers refuse WebAuthn ceremonies here, so Windows Hello, Touch ID and security keys cannot be registered or used.`,
      remedy:
        "Terminate TLS in front of Mediarr (reverse proxy with a valid certificate) and open it as https://<hostname>.",
    });
  }

  // 3. relying-party id must be a DNS name
  if (rpId && isIP(rpId) !== 0) {
    checks.push({
      id: "rp-id",
      level: "BLOCKED",
      title: "Relying-party id is an IP address",
      detail: `"${rpId}" cannot be a WebAuthn relying-party id; browsers require a DNS hostname.`,
      remedy:
        "Give Mediarr a hostname (local DNS or a real domain) and use it in MEDIARR_PUBLIC_URL and in the browser.",
    });
  } else if (rpId) {
    checks.push({
      id: "rp-id",
      level: "READY",
      title: "Relying-party id",
      detail: `Passkeys will be bound to "${rpId}". Changing the hostname later requires re-enrolling every passkey.`,
    });
  }

  // 4. request origin must equal the pinned origin
  if (input.publicUrl && request && expectedOrigin && request.origin !== expectedOrigin) {
    checks.push({
      id: "origin-match",
      level: "BLOCKED",
      title: "Browser origin differs from the public origin",
      detail: `This page is open at ${request.origin} but MEDIARR_PUBLIC_URL is ${expectedOrigin}; ceremonies from this origin are rejected.`,
      remedy: `Open Mediarr at ${expectedOrigin}, or correct MEDIARR_PUBLIC_URL.`,
    });
  } else if (input.publicUrl && request) {
    checks.push({
      id: "origin-match",
      level: "READY",
      title: "Browser origin matches",
      detail: `${request.origin} is the pinned public origin.`,
    });
  }

  // 5. proxy trust: forwarded headers present but not trusted → protocol/IP would be wrong
  const forwarded =
    input.forwardedHeaders.proto || input.forwardedHeaders.for || input.forwardedHeaders.host;
  const proxiesTrusted =
    input.trustedProxies === true ||
    (Array.isArray(input.trustedProxies) && input.trustedProxies.length > 0);
  if (forwarded && !proxiesTrusted) {
    checks.push({
      id: "trusted-proxy",
      level: "WARNING",
      title: "Forwarded headers are not trusted",
      detail:
        "A reverse proxy is adding X-Forwarded-* headers, but MEDIARR_TRUSTED_PROXIES is empty, so Mediarr sees the proxy's address and plain HTTP instead of the client's.",
      remedy: "Set MEDIARR_TRUSTED_PROXIES to the proxy's IP or CIDR.",
    });
  } else if (forwarded) {
    checks.push({
      id: "trusted-proxy",
      level: "READY",
      title: "Reverse proxy trusted",
      detail: `Forwarded protocol "${input.forwardedHeaders.proto ?? "?"}" is accepted from the configured proxy allow-list.`,
    });
  }

  // 6. secure cookies must follow HTTPS
  if (canonical && canonical.protocol === "https:" && !input.secureCookies) {
    checks.push({
      id: "secure-cookies",
      level: "WARNING",
      title: "Session cookie is not marked Secure",
      detail:
        "Mediarr is reached over HTTPS but MEDIARR_SECURE_COOKIES is off; the session cookie could also travel over plain HTTP.",
      remedy: "Set MEDIARR_SECURE_COOKIES=1 once HTTPS is the only way in.",
    });
  } else if (canonical && canonical.protocol === "https:") {
    checks.push({
      id: "secure-cookies",
      level: "READY",
      title: "Secure cookies",
      detail: "Session cookies are Secure.",
    });
  }

  const oidcRedirectUri = input.publicUrl
    ? `${input.publicUrl.replace(/\/$/, "")}/api/v1/auth/oidc/callback`
    : null;
  if (input.oidcConfigured) {
    checks.push({
      id: "oidc-redirect",
      level: oidcRedirectUri ? "READY" : "BLOCKED",
      title: "OIDC redirect URI",
      detail: oidcRedirectUri
        ? `Register exactly ${oidcRedirectUri} at the identity provider.`
        : "OIDC needs MEDIARR_PUBLIC_URL for an unambiguous callback.",
    });
  }

  return {
    verdict: checks.some((c) => c.level === "BLOCKED") ? "not_ready" : "ready",
    rpId,
    expectedOrigin,
    requestOrigin: request?.origin ?? null,
    oidcRedirectUri,
    checks,
  };
}

function parseOrigin(value: string | null): URL | null {
  if (!value || value === "null") return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

function originFromHost(protocol: string, host: string | null): URL | null {
  if (!host) return null;
  return parseOrigin(`${protocol === "https" ? "https" : "http"}://${host}`);
}

function isSecure(url: URL): boolean {
  return url.protocol === "https:" || url.hostname === "localhost" || url.hostname === "127.0.0.1";
}
