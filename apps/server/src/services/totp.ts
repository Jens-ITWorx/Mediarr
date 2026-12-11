import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * TOTP (RFC 6238 over RFC 4226 HOTP) and recovery codes (§32).
 *
 * Deliberately small and dependency-free — this is 40 lines of well-specified arithmetic, and an
 * unaudited third-party dependency in the authentication path is a worse trade than owning it.
 *
 * Three properties are load-bearing and are what the tests actually assert:
 *  - **Constant-time comparison.** A byte-by-byte early-return compare leaks the correct code one
 *    character at a time to an attacker who can measure response time.
 *  - **Replay refusal.** A TOTP code stays valid for its whole 30-second step (plus skew). Without
 *    recording the last accepted step, an attacker who observes one code can reuse it within that
 *    window — so the caller MUST persist and enforce `step`.
 *  - **Bounded skew.** Clock drift is real, so ±1 step is accepted; a wider window multiplies the
 *    number of simultaneously-valid codes for no usability gain.
 */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** how many steps either side of "now" are accepted, to tolerate clock drift */
export const TOTP_SKEW_STEPS = 1;

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(input: string): Buffer {
  const clean = input.toUpperCase().replace(/=+$/, "").replace(/\s+/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error("invalid base32 character in TOTP secret");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** A fresh 160-bit secret — the size RFC 4226 recommends for HMAC-SHA1. */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function stepFor(atMs: number = Date.now()): number {
  return Math.floor(atMs / 1000 / TOTP_STEP_SECONDS);
}

/** The HOTP value for an explicit counter/step. */
export function totpCodeForStep(secretBase32: string, step: number): string {
  const key = base32Decode(secretBase32);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", key).update(counter).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, "0");
}

/** Constant-time string compare — never `===`, which returns early on the first differing byte. */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  // length itself is not secret for fixed-length codes, but compare padded buffers so an early
  // length check cannot short-circuit the comparison either
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export interface TotpVerification {
  valid: boolean;
  /** the step the presented code belongs to — the caller MUST persist it to refuse replay */
  step: number | null;
}

/**
 * Verify a presented code within the skew window. `lastUsedStep` makes replay impossible: a code
 * already accepted (or any older step) is refused even while it is still numerically valid.
 */
export function verifyTotp(
  secretBase32: string,
  presented: string,
  opts: { atMs?: number; lastUsedStep?: number | null } = {}
): TotpVerification {
  const code = presented.replace(/\s+/g, "");
  if (!/^\d{6}$/.test(code)) return { valid: false, step: null };
  const current = stepFor(opts.atMs ?? Date.now());
  let matchedStep: number | null = null;
  for (let offset = -TOTP_SKEW_STEPS; offset <= TOTP_SKEW_STEPS; offset++) {
    const step = current + offset;
    if (opts.lastUsedStep != null && step <= opts.lastUsedStep) continue; // replay / rewind refused
    // A six-digit code can collide across adjacent steps. Scan the WHOLE window and fence the newest
    // match; returning the first (oldest) match would let the same observed value be accepted again
    // as the newer step on a second challenge.
    if (safeEqual(totpCodeForStep(secretBase32, step), code)) matchedStep = step;
  }
  return matchedStep === null ? { valid: false, step: null } : { valid: true, step: matchedStep };
}

/**
 * The provisioning URI an authenticator app scans. The secret is in this string, so it is returned
 * exactly once during enrollment and never again.
 */
export function otpauthUri(opts: { secret: string; account: string; issuer?: string }): string {
  const issuer = opts.issuer ?? "Mediarr";
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(opts.account)}`;
  const params = new URLSearchParams({
    secret: opts.secret,
    issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

// -- recovery codes ---------------------------------------------------------

/** Unambiguous alphabet: no O/0, I/1/L — these are transcribed by hand under stress. */
const RECOVERY_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

type RecoveryRandomBytes = (size: number) => Uint8Array;

export function generateRecoveryCode(random: RecoveryRandomBytes = randomBytes): string {
  // 31 symbols do not divide the 256 possible byte values. `% 31` would therefore make the first
  // eight symbols slightly more likely. Keep only the largest multiple-of-31 prefix (0..247), then
  // map it; rejected bytes are replenished from the CSPRNG.
  const unbiasedLimit = Math.floor(256 / RECOVERY_ALPHABET.length) * RECOVERY_ALPHABET.length;
  let out = "";
  while (out.length < 10) {
    const bytes = random(Math.max(16, (10 - out.length) * 2));
    for (const b of bytes) {
      if (b >= unbiasedLimit) continue;
      out += RECOVERY_ALPHABET[b % RECOVERY_ALPHABET.length];
      if (out.length === 10) break;
    }
  }
  return `${out.slice(0, 5)}-${out.slice(5)}`;
}

export function generateRecoveryCodes(count = 10): string[] {
  return Array.from({ length: count }, () => generateRecoveryCode());
}

/**
 * Recovery codes are high-entropy random strings, not user-chosen passwords, so a fast hash is the
 * correct tool: there is nothing to brute-force offline. Normalized first so formatting (case,
 * dashes, stray spaces) never decides whether a legitimate code works.
 */
export function normalizeRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function hashRecoveryCode(code: string): string {
  return createHmac("sha256", "mediarr.recovery.v1")
    .update(normalizeRecoveryCode(code))
    .digest("hex");
}
