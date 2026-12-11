/**
 * SN072 — the address a phone opens to set up notifications: this Mediarr's own origin and the
 * web-push settings. It carries no code, token or secret; the phone signs in normally.
 */
export function phoneLinkUrl(origin: string): string {
  return `${origin.replace(/\/+$/, "")}/integrations#web-push`;
}

/** A loopback address only works on this computer, so a phone cannot open it. */
export function reachableFromPhone(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return !(host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host) || host === "0.0.0.0");
}

/** Web push needs a secure context; a plain-http address other than loopback will not offer it. */
export function pushNeedsHttps(protocol: string, hostname: string): boolean {
  return protocol === "http:" && reachableFromPhone(hostname);
}
export type SecurityPhoneLink = { state: "ready"; url: string } | { state: "insecure" | "loopback" | "invalid"; url: null };
/** MA082: a navigation hint only; no grant, challenge, returnTo parameter or automatic ceremony. */
export function securityPhoneLink(origin: string): SecurityPhoneLink {
  let url: URL;
  try { url = new URL(origin); } catch { return { state: "invalid", url: null }; }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash || url.origin === "null") return { state: "invalid", url: null };
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, ""), mapped = /^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/i.exec(host);
  const mappedLocal = mapped !== null && (parseInt(mapped[1]!, 16) <= 0x00ff || parseInt(mapped[1]!, 16) >= 0x7f00 && parseInt(mapped[1]!, 16) <= 0x7fff);
  if (!reachableFromPhone(url.hostname) || host === "::" || /^0\./.test(host) || mappedLocal) return { state: "loopback", url: null };
  if (url.protocol !== "https:") return { state: "insecure", url: null };
  return { state: "ready", url: `${url.origin}/security#security-passkeys` };
}
