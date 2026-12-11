import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { permissionRequestFingerprint } from "./routes/permissionRequests.js";

/** SN099: asking the administrator for one blocked action is a record plus an Attention item. */
let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string;
let adminCookie: string, viewerCookie: string;
const PASSWORD = "correct-horse-battery";

const call = (cookie: string, method: "GET" | "POST", url: string, payload?: unknown) =>
  app.inject({ method, url: `/api/v1${url}`, headers: { cookie }, ...(payload ? { payload: payload as never } : {}) });

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-permission-requests-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { dataDir: tmp });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: PASSWORD } });
  adminCookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  await call(adminCookie, "POST", "/admin/users", { username: "housemate", password: PASSWORD, role: "user", adminPassword: PASSWORD });
  const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "housemate", password: PASSWORD } });
  viewerCookie = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;
}, 120_000);
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("SN099 permission requests", () => {
  it("records one request, raises one Attention item and never executes anything", async () => {
    const body = { action: "downloads.controls", label: "Pause Severance", resourceRef: "series:s1" };
    await runtime.mode.setObserve(true);
    expect((await call(viewerCookie, "POST", "/permission-requests", body)).statusCode).not.toBe(201);
    expect(await dbCtx.handle.db.selectFrom("permission_requests").selectAll().execute()).toEqual([]);
    await runtime.mode.setObserve(false);

    const first = await call(viewerCookie, "POST", "/permission-requests", body);
    expect(first.statusCode, first.body).toBe(201);
    const again = await call(viewerCookie, "POST", "/permission-requests", body);
    expect(again.statusCode).toBe(200);
    expect(again.json().id).toBe(first.json().id);

    const incident = await dbCtx.handle.db
      .selectFrom("attention_incidents")
      .selectAll()
      .where("fingerprint", "=", permissionRequestFingerprint(first.json().id))
      .executeTakeFirstOrThrow();
    expect(incident.state).toBe("open");
    expect(incident.title).toContain("housemate");

    // the member cannot decide, the administrator can; the member sees the answer
    expect((await call(viewerCookie, "GET", "/permission-requests")).statusCode).toBe(403);
    expect((await call(viewerCookie, "POST", `/permission-requests/${first.json().id}/decision`, { decision: "approve" })).statusCode).toBe(403);
    const listed = (await call(adminCookie, "GET", "/permission-requests")).json().requests;
    expect(listed[0]).toMatchObject({ label: "Pause Severance", requester: "housemate", status: "pending" });
    const decided = await call(adminCookie, "POST", `/permission-requests/${first.json().id}/decision`, { decision: "deny" });
    expect(decided.statusCode, decided.body).toBe(200);
    expect((await call(adminCookie, "POST", `/permission-requests/${first.json().id}/decision`, { decision: "approve" })).statusCode).toBe(409);
    const mine = (await call(viewerCookie, "GET", "/permission-requests/mine")).json().requests;
    expect(mine[0]).toMatchObject({ status: "denied" });
    const resolved = await dbCtx.handle.db
      .selectFrom("attention_incidents")
      .select("state")
      .where("fingerprint", "=", permissionRequestFingerprint(first.json().id))
      .executeTakeFirstOrThrow();
    expect(resolved.state).toBe("resolved");
  });

  it("refuses an unknown action and an administrator asking", async () => {
    expect((await call(viewerCookie, "POST", "/permission-requests", { action: "users.delete", label: "x" })).statusCode).toBe(400);
    expect((await call(adminCookie, "POST", "/permission-requests", { action: "downloads.first", label: "x" })).statusCode).toBe(409);
  });
});
