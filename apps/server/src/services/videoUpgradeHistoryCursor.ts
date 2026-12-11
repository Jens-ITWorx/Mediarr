import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

const purpose = Buffer.from("mediarr/video-upgrade-history/cursor/v1");
/** Uses existing persistent server key material; bookkeeping counters are never public cursor JSON. */
export class VideoUpgradeHistoryCursor {
  readonly #keys: Buffer[];
  constructor(secret: { reveal(): string }, previous?: { reveal(): string }) {
    this.#keys = [secret, ...(previous ? [previous] : [])].map(value => createHash("sha256").update(purpose).update(value.reveal()).digest());
  }
  seal(value: unknown): string {
    const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", this.#keys[0]!, iv);
    cipher.setAAD(purpose);
    const encoded = Buffer.from(JSON.stringify(value));
    if (encoded.byteLength > 2000) throw new Error("Video history cursor exceeds its bound");
    const ciphertext = Buffer.concat([cipher.update(encoded), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
  }
  open(raw: string): unknown {
    if (!/^[A-Za-z0-9_-]{39,4096}$/.test(raw)) throw new Error("Invalid video history cursor");
    const encoded = Buffer.from(raw, "base64url");
    if (encoded.byteLength < 29 || encoded.byteLength > 2048) throw new Error("Invalid video history cursor");
    for (const key of this.#keys) {
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, encoded.subarray(0, 12));
        decipher.setAAD(purpose); decipher.setAuthTag(encoded.subarray(12, 28));
        return JSON.parse(Buffer.concat([decipher.update(encoded.subarray(28)), decipher.final()]).toString("utf8")) as unknown;
      } catch { /* A configured previous key may still own this paging window. */ }
    }
    throw new Error("Invalid video history cursor");
  }
}
