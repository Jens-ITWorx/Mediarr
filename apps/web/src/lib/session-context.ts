/**
 * ST091: the context that makes an unknown session recognizable: which kind of device it is and
 * whether it signed in from the home network or from outside.
 */
export type SessionNetwork = "lan" | "external" | "unknown";
export type SessionDevice = "phone" | "tablet" | "desktop" | "unknown";

function ipv4(value: string): number[] | null {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const numbers = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  return numbers.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? numbers : null;
}

/** Private, loopback and link-local addresses (IPv4, IPv6 and IPv4-mapped IPv6) count as LAN. */
export function sessionNetwork(ip: string | null | undefined): SessionNetwork {
  if (!ip) return "unknown";
  const value = ip.trim().toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value)?.[1];
  const v4 = ipv4(mapped ?? value);
  if (v4) {
    const [a, b] = v4 as [number, number, number, number];
    if (a === 10 || a === 127) return "lan";
    if (a === 172 && b >= 16 && b <= 31) return "lan";
    if (a === 192 && b === 168) return "lan";
    if (a === 169 && b === 254) return "lan";
    if (a === 100 && b >= 64 && b <= 127) return "lan"; // carrier-grade NAT / Tailscale range
    return "external";
  }
  if (!value.includes(":")) return "unknown";
  if (value === "::1") return "lan";
  if (/^f[cd][0-9a-f]{0,2}:/.test(value)) return "lan"; // unique local fc00::/7
  if (/^fe[89ab][0-9a-f]?:/.test(value)) return "lan"; // link-local fe80::/10
  return "external";
}

export function sessionDevice(userAgent: string | null | undefined): SessionDevice {
  if (!userAgent) return "unknown";
  if (/iPad|Tablet|Android(?!.*Mobile)/i.test(userAgent)) return "tablet";
  if (/iPhone|Mobile|Android/i.test(userAgent)) return "phone";
  if (/Windows|Macintosh|Mac OS X|Linux|CrOS/i.test(userAgent)) return "desktop";
  return "unknown";
}
