import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ProviderHealthStore } from "@mediarr/metadata";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * Metadata provider API = the Integration Center contract. Verifies the descriptor shape
 * (machine-readable usage/licensing, credential state, governance utilization, health) and the
 * runtime credential flow (redacted on read, merged on write, never re-exposed in plaintext).
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-meta-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

interface ProviderDto {
  key: string;
  requiresCredential: boolean;
  credentialConfigured: boolean;
  enabled: boolean;
  usage: {
    access: string;
    attributionRequired: boolean;
    commercialUse: string;
    cachingRecommended: boolean;
    velocitySensitivity: string;
  };
  credentialStatus: { key: string; configured: boolean; source: string | null }[];
  governance: Record<string, number>;
  cache: { entries: number; fresh: number };
  health: unknown;
}
const providers = async (): Promise<ProviderDto[]> =>
  (
    await app.inject({ method: "GET", url: "/api/v1/metadata/providers", headers: { cookie } })
  ).json().providers as ProviderDto[];

describe("GET /metadata/providers — Integration Center contract", () => {
  it("exposes machine-readable usage/licensing + credential state for every provider", async () => {
    const list = await providers();
    const byKey = Object.fromEntries(list.map((p) => [p.key, p])) as Record<string, ProviderDto>;
    const get = (k: string): ProviderDto => {
      const p = byKey[k];
      if (!p) throw new Error(`provider ${k} missing from /metadata/providers`);
      return p;
    };

    // ComicVine: non-commercial, attribution required, credential required, disabled until keyed
    const cv = get("comicvine");
    expect(cv.usage.access).toBe("requires-own-credential");
    expect(cv.usage.attributionRequired).toBe(true);
    expect(cv.usage.commercialUse).toBe("non-commercial-only");
    expect(cv.usage.cachingRecommended).toBe(true);
    expect(cv.requiresCredential).toBe(true);
    expect(cv.credentialConfigured).toBe(false);
    expect(cv.enabled).toBe(false);
    expect(cv.credentialStatus).toEqual([
      { key: "COMICVINE_API_KEY", configured: false, source: null },
    ]);

    // TMDB: separate commercial terms; TVDB: project-tier dependent
    expect(get("tmdb").usage.commercialUse).toBe("separate-license-required");
    expect(get("tvdb").usage.commercialUse).toBe("project-tier-dependent");

    // keyless providers are enabled and need no credential
    expect(get("anilist").requiresCredential).toBe(false);
    expect(get("anilist").enabled).toBe(true);
    expect(get("musicbrainz").usage.velocitySensitivity).toBe("high");

    // governance utilization + cache effectiveness + health are present for the Integration Center
    expect(cv.governance).toHaveProperty("backgroundBudget");
    expect(cv.cache).toEqual({ entries: 0, fresh: 0 }); // nothing cached yet in a fresh instance
    expect("health" in cv).toBe(true);
  });

  it("sanitizes adversarial provider failures before persistence and on legacy readback", async () => {
    const raw =
      "provider failed https://user:password@metadata.example.test/private?apikey=META_API_CANARY Authorization: Bearer META_BEARER_CANARY Cookie: sid=META_COOKIE_CANARY";
    const health = new ProviderHealthStore(dbCtx.handle.db);
    await health.recordFailure("tmdb", raw, 5, 60_000);

    const persisted = await dbCtx.handle.db
      .selectFrom("metadata_provider_health")
      .select("last_error")
      .where("provider", "=", "tmdb")
      .executeTakeFirstOrThrow();
    expect(persisted.last_error).not.toContain("password");
    expect(persisted.last_error).not.toContain("META_API_CANARY");
    expect(persisted.last_error).not.toContain("META_BEARER_CANARY");
    expect(persisted.last_error).not.toContain("META_COOKIE_CANARY");
    expect(persisted.last_error).toContain("metadata.example.test/private");

    const legacyRaw =
      "legacy https://old-user:OLD_PASSWORD@metadata.example.test/legacy?token=OLD_TOKEN";
    await dbCtx.handle.db
      .updateTable("metadata_provider_health")
      .set({ last_error: legacyRaw })
      .where("provider", "=", "tmdb")
      .execute();

    const tmdb = (await providers()).find((provider) => provider.key === "tmdb") as
      (ProviderDto & { health: { lastError: string | null } | null }) | undefined;
    expect(tmdb?.health?.lastError).toContain("metadata.example.test/legacy");
    expect(tmdb?.health?.lastError).not.toContain("OLD_PASSWORD");
    expect(tmdb?.health?.lastError).not.toContain("OLD_TOKEN");

    const directHealth = await app.inject({
      method: "GET",
      url: "/api/v1/metadata/providers/health",
      headers: { cookie },
    });
    expect(directHealth.statusCode).toBe(200);
    const directTmdb = directHealth
      .json<{ providers: { provider: string; lastError: string | null }[] }>()
      .providers.find((provider) => provider.provider === "tmdb");
    expect(directTmdb?.lastError).toContain("metadata.example.test/legacy");
    expect(directTmdb?.lastError).not.toContain("OLD_PASSWORD");
    expect(directTmdb?.lastError).not.toContain("OLD_TOKEN");
  });
});

describe("credential configuration flow (redacted, merged, never re-exposed)", () => {
  it("PUT stores a key, flips configured to true, and only ever echoes a redacted value", async () => {
    const put = await app.inject({
      method: "PUT",
      url: "/api/v1/metadata/providers/tmdb/credentials",
      headers: { cookie },
      payload: { secrets: { TMDB_API_KEY: "super-secret-key" } },
    });
    expect(put.statusCode).toBe(200);
    const body = put.json();
    expect(body.ok).toBe(true);
    // the raw value is NEVER echoed back
    expect(JSON.stringify(body)).not.toContain("super-secret-key");
    expect(body.secrets.TMDB_API_KEY).not.toBe("super-secret-key");
    expect(body.credentialStatus).toEqual([
      { key: "TMDB_API_KEY", configured: true, source: "store" },
    ]);

    const tmdb = (await providers()).find((p) => p.key === "tmdb")!;
    expect(tmdb.credentialConfigured).toBe(true);
    expect(tmdb.enabled).toBe(true);
    // no listing endpoint ever returns the raw secret
    expect(JSON.stringify(tmdb)).not.toContain("super-secret-key");
  });

  it("rejects credential keys the provider does not declare", async () => {
    await app.inject({
      method: "PUT",
      url: "/api/v1/metadata/providers/tmdb/credentials",
      headers: { cookie },
      payload: { secrets: { NOT_A_REAL_KEY: "x" } },
    });
    const tmdb = (await providers()).find((p) => p.key === "tmdb")!;
    // TMDB stays configured from the earlier valid write; the bogus key was ignored
    expect(tmdb.credentialConfigured).toBe(true);
  });

  it("DELETE clears stored credentials (configured returns to false)", async () => {
    const del = await app.inject({
      method: "DELETE",
      url: "/api/v1/metadata/providers/tmdb/credentials",
      headers: { cookie },
    });
    expect(del.statusCode).toBe(200);
    const tmdb = (await providers()).find((p) => p.key === "tmdb")!;
    expect(tmdb.credentialConfigured).toBe(false);
  });

  it("404s an unknown provider", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/metadata/providers/nope/credentials",
      headers: { cookie },
      payload: { secrets: { X: "y" } },
    });
    expect(res.statusCode).toBe(404);
  });
});
