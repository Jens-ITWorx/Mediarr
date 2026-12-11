import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

it("allows encrypted artwork setup in Observe while preserving all broader effect restrictions", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-artwork-credentials-"));
  const ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const runtime = createRuntime(db, { dataDir: dir, masterKey: "42".repeat(32) });
  const app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
  });
  try {
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    await runtime.mode.setObserve(true);
    const put = (key: string, payload: object, auth = cookie) =>
      app.inject({
        method: "PUT",
        url: `/api/v1/metadata/artwork-credentials/${key}`,
        payload,
        headers: { cookie: auth },
      });
    for (const [key, name] of [
      ["tmdb", "TMDB_API_KEY"],
      ["tvdb", "TVDB_API_KEY"],
      ["comicvine", "COMICVINE_API_KEY"],
    ] as const) {
      const response = await put(key, { secrets: { [name]: "artwork-test-canary" } });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.body).not.toContain("artwork-test-canary");
      if (key === "comicvine") expect(response.json().jobId).toBeNull();
      else expect(response.json().jobId).toBeTruthy();
      const row = await db
        .selectFrom("metadata_provider_credentials")
        .select("secrets")
        .where("provider", "=", key)
        .executeTakeFirstOrThrow();
      expect(row.secrets).not.toContain("artwork-test-canary");
      expect(await runtime.metadataCredentials.resolve(key, name)).toBe("artwork-test-canary");
    }
    const jobs = await db.selectFrom("jobs").selectAll().execute();
    const beforePin = await app.inject({
      method: "GET",
      url: "/api/v1/metadata/providers",
      headers: { cookie },
    });
    const tvdbBefore = beforePin
      .json()
      .providers.find((provider: { key: string }) => provider.key === "tvdb");
    expect(tvdbBefore.credentialConfigured).toBe(true);
    expect(tvdbBefore.optionalCredentialKeys).toEqual(["TVDB_PIN"]);
    expect(tvdbBefore.credentialStatus).toContainEqual({
      key: "TVDB_PIN",
      configured: false,
      source: null,
    });
    const pin = await put("tvdb", {
      secrets: { TVDB_PIN: "pin-fixture-canary", TVDB_API_KEY: "" },
    });
    expect(pin.statusCode, pin.body).toBe(200);
    expect(pin.body).not.toContain("pin-fixture-canary");
    expect(await runtime.metadataCredentials.resolve("tvdb", "TVDB_API_KEY")).toBe(
      "artwork-test-canary"
    );
    expect(await runtime.metadataCredentials.resolve("tvdb", "TVDB_PIN")).toBe(
      "pin-fixture-canary"
    );
    const storedPin = await db
      .selectFrom("metadata_provider_credentials")
      .select("secrets")
      .where("provider", "=", "tvdb")
      .executeTakeFirstOrThrow();
    expect(storedPin.secrets).not.toContain("pin-fixture-canary");
    expect((await put("tvdb", { secrets: { TVDB_PIN: "  " } })).statusCode).toBe(200);
    expect(await runtime.metadataCredentials.resolve("tvdb", "TVDB_PIN")).toBe(
      "pin-fixture-canary"
    );
    expect((await put("tmdb", { secrets: { TVDB_PIN: "pin-fixture-canary" } })).statusCode).toBe(
      400
    );
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.type).toBe("library.enrich-sweep");
    expect(JSON.parse(jobs[0]!.payload!)).toEqual({ retryFailed: true });
    expect(JSON.stringify(jobs)).not.toContain("artwork-test-canary");
    for (const payload of [
      { secrets: {} },
      { secrets: { TVDB_API_KEY: "x" } },
      { secrets: { TMDB_API_KEY: "x", OTHER: "x" } },
      { secrets: { TMDB_API_KEY: "x" }, enabled: true },
    ]) {
      expect((await put("tmdb", payload)).statusCode).toBe(400);
    }
    expect((await put("comicvine", { secrets: { TMDB_API_KEY: "x" } })).statusCode).toBe(400);
    expect((await put("other", { secrets: { COMICVINE_API_KEY: "x" } })).statusCode).toBe(503);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/v1/metadata/providers/tmdb/credentials",
          headers: { cookie },
          payload: { secrets: { TMDB_API_KEY: "x" } },
        })
      ).statusCode
    ).toBe(503);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: "/api/v1/metadata/providers/tmdb/credentials",
          headers: { cookie },
        })
      ).statusCode
    ).toBe(503);
    await createUser(db, { username: "viewer", password: "correct-horse-viewer", role: "user" });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "viewer", password: "correct-horse-viewer" },
    });
    const viewer = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    expect((await put("tmdb", { secrets: { TMDB_API_KEY: "x" } }, viewer)).statusCode).toBe(403);
    expect(
      (await put("comicvine", { secrets: { COMICVINE_API_KEY: "x" } }, viewer)).statusCode
    ).toBe(403);
    expect(
      (
        await db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "runtime.denyAllSideEffects")
          .executeTakeFirstOrThrow()
      ).value
    ).toBe("1");
    await runtime.mode.setObserve(false);
    const genericPin = await app.inject({
      method: "PUT",
      url: "/api/v1/metadata/providers/tvdb/credentials",
      headers: { cookie },
      payload: { secrets: { TVDB_PIN: "generic-pin-canary", TVDB_API_KEY: "" } },
    });
    expect(genericPin.statusCode, genericPin.body).toBe(200);
    expect(genericPin.body).not.toContain("generic-pin-canary");
    expect(await runtime.metadataCredentials.resolve("tvdb", "TVDB_API_KEY")).toBe(
      "artwork-test-canary"
    );
    expect(await runtime.metadataCredentials.resolve("tvdb", "TVDB_PIN")).toBe(
      "generic-pin-canary"
    );
    expect(
      (
        await db
          .selectFrom("metadata_provider_credentials")
          .select("secrets")
          .where("provider", "=", "tvdb")
          .executeTakeFirstOrThrow()
      ).secrets
    ).not.toContain("generic-pin-canary");
    const cleared = await app.inject({
      method: "DELETE",
      url: "/api/v1/metadata/providers/tvdb/credentials",
      headers: { cookie },
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().credentialStatus).toContainEqual({
      key: "TVDB_PIN",
      configured: false,
      source: null,
    });
  } finally {
    await runtime.stop();
    await app.close();
    await ctx.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
