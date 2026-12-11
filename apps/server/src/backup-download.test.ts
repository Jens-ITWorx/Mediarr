import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** ST107: a backup downloads only after the administrator re-enters the password (single-use ticket). */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-backup-download-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 10_000, dataDir: tmp, appConfig: { allowPrivateHosts: [] } });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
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

describe("ST107 backup download", () => {
  it("needs the password, issues a single-use ticket and streams the exact file", async () => {
    const created = await app.inject({ method: "POST", url: "/api/v1/system/backups", headers: { cookie } });
    expect(created.statusCode, created.body).toBe(201);
    const backup = created.json() as { name: string; sizeBytes: number; sha256: string };
    const ticketFor = (password: string) =>
      app.inject({
        method: "POST",
        url: `/api/v1/system/backups/${backup.name}/download-ticket`,
        headers: { cookie },
        payload: { password },
      });
    expect((await ticketFor("wrong-password-here")).statusCode).toBe(403);
    const issued = await ticketFor("correct-horse-battery");
    expect(issued.statusCode, issued.body).toBe(200);
    const { ticket } = issued.json() as { ticket: string };
    const url = `/api/v1/system/backups/${backup.name}/download?ticket=${encodeURIComponent(ticket)}`;
    const download = await app.inject({ method: "GET", url, headers: { cookie } });
    expect(download.statusCode, download.body.slice(0, 200)).toBe(200);
    expect(download.rawPayload.length).toBe(backup.sizeBytes);
    expect(download.headers["x-mediarr-backup-sha256"]).toBe(backup.sha256);
    expect(String(download.headers["content-disposition"])).toContain("attachment");
    // single use
    expect((await app.inject({ method: "GET", url, headers: { cookie } })).statusCode).toBe(403);
    // a ticket never works without the session that asked for it
    const again = (await ticketFor("correct-horse-battery")).json() as { ticket: string };
    const anonymous = await app.inject({
      method: "GET",
      url: `/api/v1/system/backups/${backup.name}/download?ticket=${encodeURIComponent(again.ticket)}`,
    });
    expect(anonymous.statusCode).toBe(401);
    const audit = await dbCtx.handle.db.selectFrom("events").select("type").where("type", "=", "backup.downloaded").execute();
    expect(audit).toHaveLength(1);
  });

  it("locks the password check after five wrong entries", async () => {
    const created = (await app.inject({ method: "POST", url: "/api/v1/system/backups", headers: { cookie } })).json() as { name: string };
    const ticketFor = (password: string) =>
      app.inject({
        method: "POST",
        url: `/api/v1/system/backups/${created.name}/download-ticket`,
        headers: { cookie },
        payload: { password },
      });
    for (let attempt = 0; attempt < 5; attempt += 1) expect((await ticketFor("wrong-password-here")).statusCode).toBe(403);
    // even the right password is refused while locked
    expect((await ticketFor("correct-horse-battery")).statusCode).toBe(429);
  });
});
