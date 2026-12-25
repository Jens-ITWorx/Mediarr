import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { LogRing } from "./services/logRing.js";

const line = (fields: Record<string, unknown>) => JSON.stringify({ level: 30, time: 1_766_000_000_000, pid: 1, hostname: "h", ...fields }) + "\n";
const ID = "0b9f6c1e-2f43-4d55-9a3e-6a1f00c0ffee";

describe("log ring", () => {
  it("keeps the newest lines, filters by level and never holds a credential", () => {
    const ring = new LogRing(3);
    expect(ring.tee(line({ msg: "first" }))).toBe(line({ msg: "first" }));
    ring.tee(line({ level: 40, msg: "careful", client: { apiKey: "abc123", url: "https://user:pw@example.test/x" } }));
    ring.tee(line({ level: 50, msg: "failed with sk-abcdefghijklmnopqrstuvwx" }));
    ring.tee(line({ level: 20, msg: "detail" }));
    ring.tee("not json");
    const all = ring.list({ minLevel: "trace", limit: 10, maskIds: false });
    expect(all.map((entry) => entry.msg)).toEqual(["careful", "failed with [REDACTED]", "detail"]);
    expect(JSON.stringify(all)).not.toMatch(/abc123|user:pw|sk-abc/);
    expect(ring.list({ minLevel: "warn", limit: 10, maskIds: false }).map((entry) => entry.level)).toEqual(["warn", "error"]);
    expect(ring.list({ minLevel: "trace", limit: 1, maskIds: false }).map((entry) => entry.msg)).toEqual(["detail"]);
  });

  it("hides lines and masks item ids for a caller who may not see them, keeping the request id", () => {
    const ring = new LogRing();
    ring.tee(line({ msg: `opened /api/v1/movies/${ID}`, reqId: ID, item: ID }));
    ring.tee(line({ msg: "scanned the adult root" }));
    const [entry, ...rest] = ring.list({ minLevel: "info", limit: 10, maskIds: true, hide: (row) => /adult/i.test(row.msg) });
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({ msg: "opened /api/v1/movies/[id]", context: { reqId: ID, item: "[id]" } });
  });
});

describe("GET /system/logs", () => {
  let ctx: TestDbContext, app: Awaited<ReturnType<typeof buildApp>>, runtime: ReturnType<typeof createRuntime>, dir: string, cookie: string;
  beforeEach(async () => {
    dir = mkdtempSync(path.join(realpathSync(tmpdir()), "mediarr-system-logs-"));
    ctx = await createSqliteTestDb();
    runtime = createRuntime(ctx.handle.db, { dataDir: dir });
    app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "warn" }), dbHandle: ctx.handle, runtime, webDistDir: path.join(dir, "no-dist") });
    await app.ready();
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "fixture-system-logs-strong" } });
    cookie = `mediarr_session=${setup.cookies.find((row) => row.name === "mediarr_session")!.value}`;
  });
  afterEach(async () => {
    await app?.close(); await runtime?.stop(); await ctx?.cleanup();
    if (dir && path.basename(dir).startsWith("mediarr-system-logs-")) rmSync(dir, { recursive: true, force: true });
  });

  it("shows the server's own recent lines, redacted, to administrators", async () => {
    app.log.warn({ password: "hunter2", detail: "disk nearly full" }, "log viewer fixture");
    const res = await app.inject({ method: "GET", url: "/api/v1/system/logs?level=warn", headers: { cookie } });
    expect(res.statusCode, res.body).toBe(200);
    const entry = res.json().entries.find((row: { msg: string }) => row.msg === "log viewer fixture");
    expect(entry).toMatchObject({ level: "warn", context: { password: "[REDACTED]", detail: "disk nearly full" } });
    expect(res.body).not.toContain("hunter2");
    const download = await app.inject({ method: "GET", url: "/api/v1/system/logs/download?level=warn", headers: { cookie } });
    expect(download.statusCode).toBe(200);
    expect(download.headers["content-disposition"]).toContain("attachment");
    expect(download.body).toContain("log viewer fixture");
  });

  it("is for administrators only and rejects an unknown level", async () => {
    expect([401, 403]).toContain((await app.inject({ method: "GET", url: "/api/v1/system/logs" })).statusCode);
    expect((await app.inject({ method: "GET", url: "/api/v1/system/logs?level=loud", headers: { cookie } })).statusCode).toBe(400);
  });
});
