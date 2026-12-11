import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** P1D — the Migration Center previews a Mylar3 instance through the same immutable-report flow. */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let donor: Server;
let donorUrl: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-mylar-"));
  donor = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    res.setHeader("content-type", "application/json");
    if (url.searchParams.get("apikey") !== "mylar-key")
      return res.end(JSON.stringify({ success: false, error: { message: "Incorrect API key" } }));
    switch (url.searchParams.get("cmd")) {
      case "getVersion":
        return res.end(JSON.stringify({ success: true, data: { version: "v0.8.2" } }));
      case "getIndex":
        return res.end(
          JSON.stringify({
            success: true,
            data: [
              {
                id: "6306",
                name: "100 Bullets",
                status: "Active",
                publisher: "DC Comics",
                year: "1999",
                totalIssues: 2,
              },
            ],
          })
        );
      case "getComic":
        return res.end(
          JSON.stringify({
            success: true,
            data: {
              comic: [],
              issues: [
                { id: "1", number: "1", status: "Downloaded" },
                { id: "2", number: "2", status: "Wanted" },
              ],
              annuals: [],
            },
          })
        );
      default:
        return res.end(JSON.stringify({ success: false, error: { message: "unknown" } }));
    }
  });
  await new Promise<void>((r) => donor.listen(0, "127.0.0.1", r));
  const addr = donor.address();
  donorUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 10_000, dataDir: tmp, appConfig: config });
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
  await app.close();
  await dbCtx.cleanup();
  await new Promise<void>((r) => donor.close(() => r()));
  rmSync(tmp, { recursive: true, force: true });
});

describe("Mylar preview through the Migration Center", () => {
  it("stores an immutable, secret-free preview report for a Mylar source", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/migration/arr/preview",
      headers: { cookie },
      payload: { app: "mylar", url: donorUrl, apiKey: "mylar-key" },
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as {
      reportId: string;
      plan: {
        source: { app: string; version: string | null };
        items: { kind: string; name: string; action: string; detail?: string }[];
      };
    };
    expect(body.plan.source).toMatchObject({ app: "mylar", version: "v0.8.2" });
    expect(body.plan.items).toEqual([
      expect.objectContaining({ kind: "comic-series", name: "100 Bullets", action: "create" }),
    ]);
    expect(body.plan.items[0]!.detail).toContain("1 downloaded");
    expect(res.body).not.toContain("mylar-key");
    const stored = await dbCtx.handle.db
      .selectFrom("migration_reports")
      .select(["source_app", "mode", "plan"])
      .where("id", "=", body.reportId)
      .executeTakeFirstOrThrow();
    expect(stored).toMatchObject({ source_app: "mylar", mode: "preview" });
    expect(stored.plan).not.toContain("mylar-key");
  });
});
