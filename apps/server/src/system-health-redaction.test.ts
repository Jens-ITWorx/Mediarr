import Fastify from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import type { Db } from "@mediarr/database";
import { registerSystemRoutes } from "./routes/system.js";

describe("public system health redaction", () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  it("never serializes a raw database failure", async () => {
    const canary = "postgres://admin:secret@db.internal/mediarr table users";
    const dataDir = mkdtempSync(path.join(tmpdir(), "mediarr-health-"));
    dirs.push(dataDir);
    const app = Fastify({ logger: false });
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const failingDb = {
      getExecutor: () => {
        throw new Error(canary);
      },
    } as unknown as Db;
    registerSystemRoutes(
      app,
      failingDb,
      loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dataDir, MEDIARR_LOG_LEVEL: "error" })
    );
    const response = await app.inject({ method: "GET", url: "/system/health" });
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain(canary);
    expect(response.json().checks[0].message).toBe("database unavailable");
    await app.close();
  });
});
