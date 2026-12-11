import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

const TOKEN = "synthetic-bootstrap-token-for-tests-only";

describe("first-admin bootstrap authority", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()?.();
  });

  it("rejects a remote setup without the configured token and accepts the matching token", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-bootstrap-"));
    const db = await createSqliteTestDb();
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: tmp,
      MEDIARR_BOOTSTRAP_TOKEN: TOKEN,
    });
    const runtime = createRuntime(db.handle.db, { pollMs: 25 });
    const app = await buildApp({
      config,
      dbHandle: db.handle,
      runtime,
      webDistDir: path.join(tmp, "none"),
    });
    await app.ready();
    cleanups.push(async () => {
      await runtime.stop();
      await app.close();
      await db.cleanup();
      rmSync(tmp, { recursive: true, force: true });
    });

    const base = {
      method: "POST" as const,
      url: "/api/v1/auth/setup",
      remoteAddress: "203.0.113.10",
      payload: { username: "admin", password: "correct-horse-battery" },
    };
    expect((await app.inject(base)).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          ...base,
          payload: { ...base.payload, bootstrapToken: TOKEN },
        })
      ).statusCode
    ).toBe(200);
  });

  it("does not trust a loopback peer to bypass bootstrap authority", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-bootstrap-proxy-"));
    const db = await createSqliteTestDb();
    const config = loadConfig({
      MEDIARR_ENV: "production",
      MEDIARR_HOST: "127.0.0.1",
      MEDIARR_DATA_DIR: tmp,
      MEDIARR_BOOTSTRAP_TOKEN: TOKEN,
    });
    const runtime = createRuntime(db.handle.db, { pollMs: 25 });
    const app = await buildApp({
      config,
      dbHandle: db.handle,
      runtime,
      webDistDir: path.join(tmp, "none"),
    });
    await app.ready();
    cleanups.push(async () => {
      await runtime.stop();
      await app.close();
      await db.cleanup();
      rmSync(tmp, { recursive: true, force: true });
    });

    const request = {
      method: "POST" as const,
      url: "/api/v1/auth/setup",
      remoteAddress: "127.0.0.1",
      payload: { username: "admin", password: "correct-horse-battery" },
    };
    expect((await app.inject(request)).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          ...request,
          payload: { ...request.payload, bootstrapToken: TOKEN },
        })
      ).statusCode
    ).toBe(200);
  });
});
