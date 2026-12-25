import type { SecretBox } from "@mediarr/config";

/**
 * Secret-field handling for settings blobs stored in the DB (R6 — encryption at rest).
 *
 * Values under keys that look secret are AES-GCM-encrypted before they touch the database and
 * decrypted only when an adapter actually needs them. Decryption is a no-op on legacy plaintext, so
 * pre-encryption rows keep working; encryption skips already-encrypted values, so re-saving a merged
 * settings blob never double-wraps. When no master key is configured the functions are transparent
 * pass-throughs (encryption is opt-in via MEDIARR_SECRET_KEY, always present in real deployments).
 */

/** Generic secret-looking keys across settings blobs. */
export const SECRET_KEY_RE = /key|token|pass|secret|cookie/i;
/** Notification webhook URLs embed bearer tokens/ids in the path → treat url-like keys as secret too. */
export const NOTIFICATION_SECRET_KEY_RE =
  /key|token|pass|secret|cookie|url|endpoint|authorization|authheader|credential/i;

const REDACTED = "•••";

/** Encrypt secret-keyed values, then serialize. */
export function sealSettings(
  settings: Record<string, unknown>,
  cipher: SecretBox | undefined,
  secretRe: RegExp = SECRET_KEY_RE
): string {
  const obj = cipher ? cipher.encryptFields(settings, (k) => secretRe.test(k)) : settings;
  return JSON.stringify(obj);
}

/** Parse and decrypt any enveloped values (plaintext fields pass through untouched). */
export function openSettings(json: string, cipher: SecretBox | undefined): Record<string, unknown> {
  const obj = JSON.parse(json) as Record<string, unknown>;
  return cipher ? cipher.decryptFields(obj) : obj;
}

/** Replace secret-keyed values with a redaction marker for API readback (never emit ciphertext or plaintext). */
export function redactSettings(
  settings: Record<string, unknown>,
  secretRe: RegExp = SECRET_KEY_RE
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(settings).map(([k, v]) => [k, secretRe.test(k) && v ? REDACTED : v])
  );
}

/**
 * Merge UI-posted settings over stored (already-decrypted) settings: a redaction marker means
 * "keep the stored secret", any other value replaces it. Callers seal the result before storing.
 */
export function mergeSettings(
  stored: Record<string, unknown>,
  incoming: Record<string, unknown>
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(incoming).map(([k, v]) => [k, v === REDACTED ? stored[k] : v])
  );
}

/**
 * An explicit `null` in UI-posted settings removes that stored setting (e.g. clearing an optional
 * field such as a download client's imported category); omitted keys stay as stored.
 */
export function withoutClearedSettings(
  merged: Record<string, unknown>,
  incoming: Record<string, unknown>
): Record<string, unknown> {
  const next = { ...merged };
  for (const [key, value] of Object.entries(incoming)) if (value === null) delete next[key];
  return next;
}

/** Encrypt a single dedicated secret column (e.g. download_clients.password); null/empty pass through. */
export function sealColumn(value: string | null, cipher: SecretBox | undefined): string | null {
  if (!cipher || value === null || value === "") return value;
  return cipher.isEncrypted(value) ? value : cipher.encrypt(value);
}

/** Decrypt a single dedicated secret column; null and legacy plaintext pass through. */
export function openColumn(value: string | null, cipher: SecretBox | undefined): string | null {
  if (!cipher || value === null) return value;
  return cipher.decrypt(value);
}
