import net from "node:net";

/**
 * Outbound network target policy. Mediarr fetches attacker-influenced URLs (indexer definitions,
 * metadata artwork, webhooks), so private/internal ranges are blocked by default and legitimate
 * LAN integrations require explicit configuration (MEDIARR_ALLOW_PRIVATE_HOSTS).
 */

/** True when the IP (v4 or v6) is loopback, private, link-local, ULA, unspecified, multicast,
 * carrier-NAT, or an IPv4-mapped form of any of those. */
export function isPrivateAddress(ip: string): boolean {
  const version = net.isIP(ip);
  if (version === 0) return true; // not an IP at all — treat as unsafe

  if (version === 4) return isPrivateV4(ip);

  const bytes = parseIpv6(ip);
  if (!bytes) return true;
  // IPv4-compatible and IPv4-mapped forms can use hexadecimal tails (for example
  // ::ffff:7f00:1). Classify their canonical last 32 bits instead of relying on dotted text.
  const compatible = bytes.slice(0, 12).every((byte) => byte === 0);
  const mapped =
    bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff;
  if (compatible || mapped) {
    return isPrivateV4(`${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`);
  }
  // Fail closed for every address outside global-unicast 2000::/3. This covers deprecated
  // site-local, translation, discard-only, benchmarking and other special-use ranges without
  // depending on a textual prefix representation.
  if ((bytes[0]! & 0xe0) !== 0x20) return true;
  if ((bytes[0]! & 0xfe) === 0xfc) return true; // ULA fc00::/7
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) return true; // link-local fe80::/10
  if (bytes[0] === 0xff) return true; // multicast ff00::/8
  // IANA special-purpose protocol assignments under 2001:0000::/23, including Teredo/ORCHID.
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2]! < 0x02) return true;
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return true; // 6to4 can tunnel private IPv4
  if (
    bytes[0] === 0x20 &&
    bytes[1] === 0x01 &&
    bytes[2] === 0x0d &&
    bytes[3] === 0xb8
  )
    return true; // documentation 2001:db8::/32
  if (
    bytes[0] === 0x3f &&
    bytes[1] === 0xff &&
    (bytes[2]! & 0xf0) === 0
  )
    return true; // documentation 3fff::/20
  return false;
}

function parseIpv6(input: string): number[] | null {
  const value = input.toLowerCase().split("%")[0]!;
  if (value.split("::").length > 2) return null;
  let normalized = value;
  const dotted = normalized.match(/(?:^|:)((?:\d{1,3}\.){3}\d{1,3})$/)?.[1];
  if (dotted) {
    const octets = dotted.split(".").map(Number);
    if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return null;
    normalized =
      normalized.slice(0, -dotted.length) +
      `${((octets[0]! << 8) | octets[1]!).toString(16)}:${((octets[2]! << 8) | octets[3]!).toString(16)}`;
  }
  const [leftText, rightText] = normalized.split("::") as [string, string?];
  const left = leftText ? leftText.split(":") : [];
  const right = rightText ? rightText.split(":") : [];
  const missing = 8 - left.length - right.length;
  if ((rightText === undefined && missing !== 0) || missing < 0) return null;
  const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.flatMap((group) => {
    const word = Number.parseInt(group, 16);
    return [word >> 8, word & 0xff];
  });
}

function isPrivateV4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a === 169 && b === 254) return true; // link-local incl. cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true; // 192.0.0/24 + 192.0.2/24 documentation
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51) return true; // 198.51.100/24 documentation
  if (a === 203 && b === 0) return true; // 203.0.113/24 documentation
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

export interface TargetPolicy {
  /** hostnames or exact IPs exempted from private-address blocking */
  allowPrivateHosts: readonly string[];
}

/** True when this hostname is explicitly exempted from private-network blocking. */
export function isHostAllowlisted(hostname: string, policy: TargetPolicy): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  return policy.allowPrivateHosts.some((a) => a.toLowerCase().replace(/\.$/, "") === h);
}

export class BlockedTargetError extends Error {
  constructor(
    readonly hostname: string,
    readonly reason: string
  ) {
    super(`Outbound request to "${hostname}" blocked: ${reason}`);
    this.name = "BlockedTargetError";
  }
}

/** Validates URL scheme + userinfo before any connection is attempted. */
export function assertSafeUrl(url: URL, policy: TargetPolicy): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new BlockedTargetError(url.hostname, `protocol ${url.protocol} not allowed`);
  }
  if (url.username || url.password) {
    throw new BlockedTargetError(url.hostname, "credentials in URL not allowed");
  }
  // IP literals can be rejected before DNS
  const bare = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(bare) && isPrivateAddress(bare) && !isHostAllowlisted(bare, policy)) {
    throw new BlockedTargetError(url.hostname, "private address");
  }
}
