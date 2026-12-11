import net from "node:net";
import { nowIso, type Db } from "@mediarr/database";
import { cachedSetting, invalidateCachedSetting } from "./settingCache.js";

/**
 * ST096 — "a second factor is required for sign-ins from outside the local network". On by
 * default (owner decision 2026-11-11): only an explicit "false" turns it off. When on, a session that did not pass a second factor is only honoured from a LAN
 * address, and a password sign-in from outside the LAN is refused for an account without one.
 *
 * The client address is Fastify's `req.ip`: behind a reverse proxy it is the proxy's own address
 * unless MEDIARR_TRUSTED_PROXIES names that proxy, in which case it is the address the proxy
 * reports in X-Forwarded-For. Without that setting every visitor looks local, which the Security
 * page explains.
 */
export const MFA_REMOTE_KEY = "auth.mfaRequiredOutsideLan";

/**
 * Strict LAN test: only loopback, RFC 1918, IPv4 link-local, IPv6 unique-local and link-local
 * (and IPv4-mapped forms of those) count. Anything else — carrier-grade NAT, unparseable input,
 * every public address — is "outside", so a doubtful address never relaxes the rule.
 */
export function isLanAddress(ip: string | undefined | null): boolean {
  if (!ip) return false;
  const value = ip.trim().toLowerCase().split("%")[0]!;
  const version = net.isIP(value);
  if (version === 4) return lanV4(value);
  if (version !== 6) return false;
  const mapped = /^(?:0{0,4}:){0,4}:?(?:0{0,4}:)?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(value);
  if (mapped) return lanV4(mapped[1]!);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(value);
  if (mappedHex) {
    const high = Number.parseInt(mappedHex[1]!, 16);
    const low = Number.parseInt(mappedHex[2]!, 16);
    return lanV4(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
  }
  if (value === "::1") return true;
  const first = Number.parseInt(value.split(":")[0] || "0", 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
  return false;
}

function lanV4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255))
    return false;
  const [a, b] = parts as [number, number, number, number];
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

export class MfaRemotePolicyService {
  constructor(private readonly db: Db) {}

  async get(): Promise<boolean> {
    const row = await this.db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", MFA_REMOTE_KEY)
      .executeTakeFirst();
    return row?.value !== "false";
  }

  /** The per-request read, cached like the MFA enforcement policy (3 s TTL, invalidated on set). */
  async getCached(): Promise<boolean> {
    return (await cachedSetting(this.db, MFA_REMOTE_KEY)) !== "false";
  }

  async set(required: boolean): Promise<void> {
    const value = required ? "true" : "false";
    const now = nowIso();
    await this.db
      .insertInto("app_settings")
      .values({ key: MFA_REMOTE_KEY, value, updated_at: now })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value, updated_at: now }))
      .execute();
    invalidateCachedSetting(MFA_REMOTE_KEY);
  }
}

/** True when this request must be treated as signed out under the outside-LAN rule. */
export function remoteMfaBlocks(required: boolean, ip: string | undefined, sessionHasMfa: boolean) {
  return required && !sessionHasMfa && !isLanAddress(ip);
}
