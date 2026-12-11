import { sha256 } from "@noble/hashes/sha2.js";

/** Preserve mutation identities on HTTP origins where Web Crypto digest is unavailable. */
export async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const subtle = globalThis.crypto?.subtle;
  // A present native implementation failing is an operational error, not a fallback signal.
  const result = typeof subtle?.digest === "function"
    ? new Uint8Array(await subtle.digest("SHA-256", bytes))
    : sha256(bytes);
  return Array.from(result, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
