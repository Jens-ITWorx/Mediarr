/**
 * Outbound HTTP(S)/SOCKS5 proxy settings (master TODO 186).
 *
 * The stored proxy URL never carries credentials: `parseOutboundProxy` splits any userinfo off so
 * callers can seal the username/password separately and show the URL itself as the redacted view.
 */

export type OutboundProxyScheme = "http" | "https" | "socks5";

export interface OutboundProxy {
  /** Normalised `scheme://host:port` without credentials, path, query or fragment. */
  url: string;
  scheme: OutboundProxyScheme;
  hostname: string;
  port: number;
  username?: string;
  password?: string;
}

export class ProxyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProxyConfigError";
  }
}

const DEFAULT_PORTS: Record<OutboundProxyScheme, number> = { http: 80, https: 443, socks5: 1080 };

/** Validates an operator-supplied proxy URL; throws ProxyConfigError with an operator message. */
export function parseOutboundProxy(raw: string): OutboundProxy {
  const value = raw.trim();
  if (!value) throw new ProxyConfigError("Proxy URL is empty");
  if (value.length > 512) throw new ProxyConfigError("Proxy URL is longer than 512 characters");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ProxyConfigError(
      "Proxy URL is not a valid URL (expected http://, https:// or socks5://host:port)"
    );
  }
  const protocol = url.protocol.replace(/:$/, "").toLowerCase();
  const scheme: OutboundProxyScheme | null =
    protocol === "http" || protocol === "https"
      ? protocol
      : protocol === "socks5" || protocol === "socks5h" || protocol === "socks"
        ? "socks5"
        : null;
  if (!scheme)
    throw new ProxyConfigError(
      `Proxy scheme ${protocol}: is not supported; use http://, https:// or socks5://`
    );
  if (!url.hostname) throw new ProxyConfigError("Proxy URL has no host");
  if ((url.pathname && url.pathname !== "/") || url.search || url.hash)
    throw new ProxyConfigError(
      "Proxy URL must be scheme://host:port without a path, query or fragment"
    );
  const port = url.port ? Number(url.port) : DEFAULT_PORTS[scheme];
  const hostname = url.hostname.toLowerCase();
  const host = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  const decode = (part: string) => {
    try {
      return decodeURIComponent(part);
    } catch {
      throw new ProxyConfigError("Proxy credentials are not valid URL encoding");
    }
  };
  return {
    url: `${scheme}://${host}:${port}`,
    scheme,
    hostname: hostname.replace(/^\[|\]$/g, ""),
    port,
    ...(url.username ? { username: decode(url.username) } : {}),
    ...(url.password ? { password: decode(url.password) } : {}),
  };
}
