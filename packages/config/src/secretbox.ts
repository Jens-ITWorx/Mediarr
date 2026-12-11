import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";

/**
 * Encryption at rest (R6) + key lifecycle (H-secret). Sensitive credentials (provider API keys,
 * download-client passwords, media-server tokens, webhook secrets, …) are AES-256-GCM-encrypted to a
 * self-describing `enc:v1:iv:tag:ciphertext` envelope under a key derived from the deployment master
 * key. The master key is NEVER stored in the database/backup it protects.
 *
 * Key lifecycle:
 *  - `fingerprint` is a stable, NON-SECRET identifier of the active key (a one-way hash of the derived
 *    key). It is persisted in encrypted-state metadata and backup manifests so a restore can DETECT a
 *    key mismatch instead of silently coming up with undecryptable secrets.
 *  - PREVIOUS keys may be supplied so data encrypted under a prior key still decrypts during a
 *    controlled rotation. `reencrypt()` decrypts (current or previous) and re-encrypts under current.
 */
const MAGIC = "enc:v1:";

export class SecretBox {
  readonly #key: Buffer; // current (encrypt) key
  readonly #decryptKeys: Buffer[]; // current + previous, tried in order on decrypt
  readonly fingerprint: string;

  constructor(masterKey: string, previousMasterKeys: string[] = []) {
    this.#key = SecretBox.#derive(masterKey);
    this.#decryptKeys = [this.#key, ...previousMasterKeys.map((k) => SecretBox.#derive(k))];
    this.fingerprint = SecretBox.fingerprintOf(masterKey);
  }

  static #derive(masterKey: string): Buffer {
    return scryptSync(masterKey, "mediarr-secretbox-v1", 32);
  }

  /** Stable, non-secret identifier of the key a master key derives — safe to store/compare/log. */
  static fingerprintOf(masterKey: string): string {
    return createHash("sha256").update(SecretBox.#derive(masterKey)).update("mediarr-keyid-v1").digest("hex").slice(0, 32);
  }

  isEncrypted(value: unknown): value is string {
    return typeof value === "string" && value.startsWith(MAGIC);
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return MAGIC + [iv, tag, ct].map((b) => b.toString("base64")).join(":");
  }

  /** Decrypt; tries the current key then any previous keys. A non-envelope passes through unchanged. */
  decrypt(blob: string): string {
    if (!this.isEncrypted(blob)) return blob;
    const parts = blob.slice(MAGIC.length).split(":");
    if (parts.length !== 3) throw new Error("malformed SecretBox envelope");
    const [ivB, tagB, ctB] = parts as [string, string, string];
    const iv = Buffer.from(ivB, "base64");
    const tag = Buffer.from(tagB, "base64");
    const ct = Buffer.from(ctB, "base64");
    let lastErr: unknown;
    for (const key of this.#decryptKeys) {
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
      } catch (err) {
        lastErr = err; // wrong key (GCM auth failure) — try the next
      }
    }
    throw new Error("SecretBox: unable to decrypt with the current or any previous key (key mismatch?)", { cause: lastErr });
  }

  /** Can this box decrypt the given envelope with any of its keys? (probe, never throws) */
  canDecrypt(blob: string): boolean {
    if (!this.isEncrypted(blob)) return true;
    try {
      this.decrypt(blob);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * H-secret / V4-S1 — can this box decrypt with ONLY the CURRENT key (ignoring previous keys)? A
   * rotation is complete for a value only when it decrypts under the NEW key alone; a value still
   * readable exclusively via a PREVIOUS key means the rotation has not yet re-encrypted it. Used to
   * VERIFY every store before the key fingerprint is flipped. (probe, never throws)
   */
  canDecryptWithCurrent(blob: string): boolean {
    if (!this.isEncrypted(blob)) return true;
    const parts = blob.slice(MAGIC.length).split(":");
    if (parts.length !== 3) return false;
    const [ivB, tagB, ctB] = parts as [string, string, string];
    try {
      const decipher = createDecipheriv("aes-256-gcm", this.#key, Buffer.from(ivB, "base64"));
      decipher.setAuthTag(Buffer.from(tagB, "base64"));
      Buffer.concat([decipher.update(Buffer.from(ctB, "base64")), decipher.final()]);
      return true;
    } catch {
      return false;
    }
  }

  /** Re-encrypt an envelope under the CURRENT key (decrypting via current or a previous key first). */
  reencrypt(blob: string): string {
    if (!this.isEncrypted(blob)) return blob;
    return this.encrypt(this.decrypt(blob));
  }

  /** Encrypt the values of a JSON object whose keys look secret (and are not already encrypted). */
  encryptFields(obj: Record<string, unknown>, isSecretKey: (k: string) => boolean): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = isSecretKey(k) && typeof v === "string" && v.length > 0 && !this.isEncrypted(v) ? this.encrypt(v) : v;
    }
    return out;
  }

  /** Decrypt every enveloped value in a JSON object (leaves plaintext fields untouched). */
  decryptFields(obj: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = this.isEncrypted(v) ? this.decrypt(v) : v;
    return out;
  }
}
