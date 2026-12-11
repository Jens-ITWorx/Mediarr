import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { SecretBox } from "@mediarr/config";
import { ProviderCredentialStore } from "./credentials.js";

/** R6: the provider credential store encrypts its secrets blob at rest. */
let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

describe("ProviderCredentialStore encryption at rest", () => {
  it("stores ciphertext but resolves plaintext for the adapter", async () => {
    const box = new SecretBox("master-key-at-least-32-chars-long-value!");
    const store = new ProviderCredentialStore(ctx.handle.db, () => undefined, box);
    await store.set("tmdb", { TMDB_API_KEY: "super-secret-tmdb-key" });

    // at rest: the DB blob is an encrypted envelope, never the plaintext
    const row = await ctx.handle.db.selectFrom("metadata_provider_credentials").select(["secrets"]).where("provider", "=", "tmdb").executeTakeFirstOrThrow();
    expect(row.secrets.startsWith("enc:v1:")).toBe(true);
    expect(row.secrets).not.toContain("super-secret-tmdb-key");

    // resolve decrypts for the adapter that actually needs it
    expect(await store.resolve("tmdb", "TMDB_API_KEY")).toBe("super-secret-tmdb-key");
    // status reports configured WITHOUT revealing the value
    const status = await store.status("tmdb", ["TMDB_API_KEY"]);
    expect(status[0]).toMatchObject({ key: "TMDB_API_KEY", configured: true, source: "store" });
  });

  it("without a cipher, remains backward-compatible (plaintext blob)", async () => {
    const store = new ProviderCredentialStore(ctx.handle.db);
    await store.set("comicvine", { COMICVINE_API_KEY: "k" });
    expect(await store.resolve("comicvine", "COMICVINE_API_KEY")).toBe("k");
  });
});
