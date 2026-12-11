import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ProviderCredentialStore, REDACTED_SECRET } from "./credentials.js";

/**
 * Credential store: runtime configuration (store first, env fallback), never-reveal status,
 * redacted-merge writes, and clear. Proves a credential is never returned in plaintext by any
 * listing/status method and that a redacted round-trip keeps the stored value.
 */
describe("ProviderCredentialStore", () => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it("resolves from the store first, then the environment fallback", async () => {
    const env: Record<string, string> = { TMDB_API_KEY: "from-env" };
    const store = new ProviderCredentialStore(ctx.handle.db, (k) => env[k]);
    // env fallback when nothing stored
    expect(await store.resolve("tmdb", "TMDB_API_KEY")).toBe("from-env");
    // stored value takes precedence
    await store.set("tmdb", { TMDB_API_KEY: "from-store" });
    expect(await store.resolve("tmdb", "TMDB_API_KEY")).toBe("from-store");
  });

  it("reports configured status WITHOUT revealing values, tagged by source", async () => {
    const env: Record<string, string> = { TVDB_API_KEY: "e" };
    const store = new ProviderCredentialStore(ctx.handle.db, (k) => env[k]);
    await store.set("tmdb", { TMDB_API_KEY: "s" });
    expect(await store.status("tmdb", ["TMDB_API_KEY"])).toEqual([
      { key: "TMDB_API_KEY", configured: true, source: "store" },
    ]);
    expect(await store.status("tvdb", ["TVDB_API_KEY"])).toEqual([
      { key: "TVDB_API_KEY", configured: true, source: "env" },
    ]);
    expect(await store.status("comicvine", ["COMICVINE_API_KEY"])).toEqual([
      { key: "COMICVINE_API_KEY", configured: false, source: null },
    ]);
  });

  it("keyless providers are always 'configured' (no credential required)", async () => {
    const store = new ProviderCredentialStore(ctx.handle.db, () => undefined);
    expect(await store.isConfigured("anilist", [])).toBe(true);
    expect(await store.isConfigured("tmdb", ["TMDB_API_KEY"])).toBe(false);
  });

  it("a redacted value on write keeps the stored secret; empty string clears one key", async () => {
    const store = new ProviderCredentialStore(ctx.handle.db, () => undefined);
    await store.set("tvdb", { TVDB_API_KEY: "real-key", TVDB_PIN: "1234" });
    // UI round-trip: posts a redacted key back but a new pin
    await store.set("tvdb", { TVDB_API_KEY: REDACTED_SECRET, TVDB_PIN: "5678" });
    expect(await store.resolve("tvdb", "TVDB_API_KEY")).toBe("real-key"); // unchanged
    expect(await store.resolve("tvdb", "TVDB_PIN")).toBe("5678"); // updated
    // clear one key with an empty string
    await store.set("tvdb", { TVDB_PIN: "" });
    expect(await store.resolve("tvdb", "TVDB_PIN")).toBeNull();
    expect(await store.resolve("tvdb", "TVDB_API_KEY")).toBe("real-key");
  });

  it("clear() removes stored credentials (env fallback still applies)", async () => {
    const env: Record<string, string> = { TMDB_API_KEY: "env-fallback" };
    const store = new ProviderCredentialStore(ctx.handle.db, (k) => env[k]);
    await store.set("tmdb", { TMDB_API_KEY: "stored" });
    await store.clear("tmdb");
    expect(await store.resolve("tmdb", "TMDB_API_KEY")).toBe("env-fallback");
  });
});
