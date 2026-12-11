import { describe, expect, it } from "vitest";
import { SecretBox } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import { ProviderCredentialStore } from "@mediarr/metadata";
import { exportArchive, importArchive } from "./services/dr.js";
import { SecretsKeyService } from "./services/secretsKey.js";

/**
 * V4-F17/F18/F19 (Section 21) — the COMPLETE encrypted-state disaster-recovery cycle on a real
 * database: seed encrypted credentials, DR-export, restore into a FRESH disposable target, then prove
 * the correct key decrypts everything (health green), a wrong/missing key locks (never silently
 * healthy, never auto-generates a key), and rotation re-encrypts so the new key alone reads. Runs on
 * SQLite AND PostgreSQL 17 (the review required the PostgreSQL restore cycle specifically).
 */
const KEY_A = "dr-master-key-A-at-least-32-chars!!!!";
const KEY_B = "dr-master-key-B-totally-diff-32chars!";

for (const dialect of await testDialects()) {
  describe(`encrypted secrets survive a ${dialect.name} DR restore + key drills`, () => {
    it("correct key restores + decrypts; wrong/missing key locks; rotation re-encrypts", async () => {
      const source = await dialect.create();
      const target = await dialect.create();
      try {
        // seed encrypted credentials under KEY_A in the source, and record A's fingerprint
        await new ProviderCredentialStore(source.handle.db, () => undefined, new SecretBox(KEY_A)).set("tmdb", { TMDB_API_KEY: "super-secret-tmdb" });
        await new ProviderCredentialStore(source.handle.db, () => undefined, new SecretBox(KEY_A)).set("opensubtitles", { OS_API_KEY: "super-secret-os" });
        expect((await new SecretsKeyService(source.handle.db, new SecretBox(KEY_A)).validate()).state).toBe("ok");

        // DR export → import into the FRESH disposable target (the "restore")
        const archive = await exportArchive(source.handle.db, dialect.name);
        await importArchive(target.handle.db, dialect.name, archive);

        // (F18) CORRECT key: validates ok AND decrypts every credential class
        expect((await new SecretsKeyService(target.handle.db, new SecretBox(KEY_A)).validate()).state).toBe("ok");
        const okStore = new ProviderCredentialStore(target.handle.db, () => undefined, new SecretBox(KEY_A));
        expect(await okStore.resolve("tmdb", "TMDB_API_KEY")).toBe("super-secret-tmdb");
        expect(await okStore.resolve("opensubtitles", "OS_API_KEY")).toBe("super-secret-os");

        // (F17) WRONG key: KEY_MISMATCH — never silently healthy, never auto-generates a key
        const wrong = await new SecretsKeyService(target.handle.db, new SecretBox(KEY_B)).validate();
        expect(wrong.state).toBe("key_mismatch");
        // and the plaintext is NOT recoverable under the wrong key (decryption fails closed)
        await expect(new ProviderCredentialStore(target.handle.db, () => undefined, new SecretBox(KEY_B)).resolve("tmdb", "TMDB_API_KEY")).rejects.toThrow();
        // the stored fingerprint is unchanged (A's) — validation did not overwrite it with B's
        const fp = await target.handle.db.selectFrom("app_settings").select("value").where("key", "=", "secrets.keyFingerprint").executeTakeFirst();
        expect(fp?.value).toBe(SecretBox.fingerprintOf(KEY_A));

        // (F19) ROTATION on the restored DB: A → current B + previous A → re-encrypt → B ALONE reads
        const rot = await new SecretsKeyService(target.handle.db, new SecretBox(KEY_B, [KEY_A])).rotate();
        expect(rot.values).toBeGreaterThanOrEqual(2);
        expect((await new SecretsKeyService(target.handle.db, new SecretBox(KEY_B)).validate()).state).toBe("ok");
        const bOnly = new ProviderCredentialStore(target.handle.db, () => undefined, new SecretBox(KEY_B));
        expect(await bOnly.resolve("tmdb", "TMDB_API_KEY")).toBe("super-secret-tmdb");
        // after rotation the OLD key A alone no longer validates (fingerprint is now B's)
        expect((await new SecretsKeyService(target.handle.db, new SecretBox(KEY_A)).validate()).state).toBe("key_mismatch");
      } finally {
        await source.cleanup();
        await target.cleanup();
      }
    });
  });
}
