import { describe, expect, it } from "vitest";
import { SecretBox } from "./secretbox.js";
import { loadConfig } from "./index.js";

describe("SecretBox — encryption at rest (R6)", () => {
  const box = new SecretBox("a-master-key-of-at-least-32-characters-long");

  it("round-trips and never stores plaintext", () => {
    const secret = "sk-live-supersecret-provider-key";
    const blob = box.encrypt(secret);
    expect(blob.startsWith("enc:v1:")).toBe(true);
    expect(blob).not.toContain(secret); // ciphertext at rest does not reveal the plaintext
    expect(box.decrypt(blob)).toBe(secret);
  });

  it("produces a fresh IV each time (no deterministic ciphertext)", () => {
    expect(box.encrypt("x")).not.toBe(box.encrypt("x"));
  });

  it("a wrong master key cannot decrypt (GCM auth)", () => {
    const blob = box.encrypt("secret");
    expect(() => new SecretBox("a-different-master-key-also-32-characters!!").decrypt(blob)).toThrow();
  });

  it("tolerates legacy plaintext (non-envelope passes through)", () => {
    expect(box.decrypt("legacy-plaintext")).toBe("legacy-plaintext");
  });

  it("field-level encrypt/decrypt only touches secret-looking keys", () => {
    const isSecret = (k: string) => /key|token|pass|secret/i.test(k);
    const enc = box.encryptFields({ url: "http://x", apiKey: "secret", name: "n" }, isSecret);
    expect(enc.url).toBe("http://x"); // non-secret untouched
    expect(String(enc.apiKey).startsWith("enc:v1:")).toBe(true);
    const dec = box.decryptFields(enc);
    expect(dec.apiKey).toBe("secret");
  });
});

describe("trusted proxies config (R6.4)", () => {
  const base = { MEDIARR_ENV: "test", MEDIARR_DATA_DIR: "./.data-test", MEDIARR_SECRET_KEY: "x".repeat(32) };
  it("defaults to NOT trusting proxies (direct client cannot spoof X-Forwarded-For)", () => {
    expect(loadConfig(base as never).trustedProxies).toBe(false);
  });
  it("parses an explicit CIDR/IP allow-list", () => {
    expect(loadConfig({ ...base, MEDIARR_TRUSTED_PROXIES: "127.0.0.1, 10.0.0.0/8" } as never).trustedProxies).toEqual(["127.0.0.1", "10.0.0.0/8"]);
  });
});
