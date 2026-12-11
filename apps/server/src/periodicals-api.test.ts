import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { SafeHttpClient } from "@mediarr/networking";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** Master TODO 358 — periodical publications: subscribe, catalogue, fetch, verify, keep newest. */
let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string, cookie: string;
let feedServer: Server, base: string;

const feed = () => `<?xml version="1.0"?><rss version="2.0"><channel><title>Maker Weekly</title>
  <item><title>Issue 3</title><guid>mw-3</guid><pubDate>Sat, 24 Oct 2026 08:00:00 GMT</pubDate>
    <enclosure url="${base}/mw-3.pdf" type="application/pdf"/></item>
  <item><title>Issue 2</title><guid>mw-2</guid><pubDate>Sat, 17 Oct 2026 08:00:00 GMT</pubDate>
    <enclosure url="${base}/mw-2.pdf" type="application/pdf"/></item>
  <item><title>Issue 1</title><guid>mw-1</guid><pubDate>Sat, 10 Oct 2026 08:00:00 GMT</pubDate>
    <enclosure url="${base}/login.pdf" type="application/pdf"/></item>
  <item><title>Audio extra</title><guid>mw-a</guid><enclosure url="${base}/a.mp3" type="audio/mpeg"/></item>
</channel></rss>`;

beforeAll(async () => {
  feedServer = createServer((req, res) => {
    if (req.url === "/second.rss")
      return res
        .writeHead(200, { "content-type": "application/rss+xml" })
        .end(feed().replace("Maker Weekly", "Second Weekly").replaceAll("<guid>mw-", "<guid>sw-"));
    if (req.url === "/feed.rss")
      return res.writeHead(200, { "content-type": "application/rss+xml" }).end(feed());
    if (req.url === "/mw-3.pdf" || req.url === "/mw-2.pdf")
      return res
        .writeHead(200, { "content-type": "application/pdf" })
        .end(`%PDF-1.7\n${req.url}\n%%EOF`);
    if (req.url === "/login.pdf")
      return res.writeHead(200, { "content-type": "text/html" }).end("<html>please sign in</html>");
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => feedServer.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(feedServer.address() as AddressInfo).port}`;
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-periodicals-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
    MEDIARR_PERIODICAL_ROOT: path.join(tmp, "periodicals"),
  });
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 25,
    dataDir: tmp,
    appConfig: config,
    directMediaHttp: new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 }),
  });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  await runtime.start();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  await runtime.mode.setObserve(false);
}, 120_000);
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  await new Promise<void>((resolve) => feedServer.close(() => resolve()));
  rmSync(tmp, { recursive: true, force: true });
});

const call = (method: "GET" | "POST" | "PUT", url: string, payload?: unknown) =>
  app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(payload ? { payload } : {}),
  });

type Issue = {
  identityId: string;
  title: string;
  fileAssetId: string | null;
  wanted: boolean;
  lastError: string | null;
  format: string | null;
  volume: string;
  monitored: boolean;
};
const detail = async (id: string) =>
  (await call("GET", `/periodicals/${id}`)).json() as { issues: Issue[]; total: number };
const until = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("condition not reached");
};

it("subscribes, catalogues by volume, imports verified PDFs and keeps only the newest", async () => {
  const preview = await call("POST", "/periodicals/preview", { feedUrl: `${base}/feed.rss` });
  expect(preview.statusCode, preview.body).toBe(200);
  expect(preview.json()).toMatchObject({ issues: 4, byFormat: { pdf: 3, other: 1 } });

  const created = await call("POST", "/periodicals", {
    feedUrl: `${base}/feed.rss`,
    backfill: "none",
  });
  expect(created.statusCode, created.body).toBe(201);
  const { publicationId } = created.json() as { publicationId: string };
  expect((await call("POST", "/periodicals", { feedUrl: `${base}/feed.rss` })).statusCode).toBe(
    409
  );

  const catalogue = await detail(publicationId);
  expect(catalogue.total).toBe(4);
  const byTitle = (title: string) => catalogue.issues.find((issue) => issue.title === title)!;
  // the catalogue starts skipped: only accepted or explicitly wanted issues are fetched
  expect(byTitle("Issue 3")).toMatchObject({
    wanted: false,
    monitored: false,
    format: "pdf",
    volume: "2026",
  });
  expect(byTitle("Audio extra")).toMatchObject({ wanted: false, format: null, volume: "Undated" });

  const download = async (title: string) => {
    const response = await call(
      "POST",
      `/periodicals/${publicationId}/issues/${byTitle(title).identityId}/download`
    );
    expect(response.statusCode, response.body).toBe(202);
  };
  await download("Issue 2");
  await until(async () =>
    (await detail(publicationId)).issues.some((i) => i.title === "Issue 2" && i.fileAssetId)
  );
  const second = path.join(
    tmp,
    "periodicals",
    "Maker Weekly",
    "2026",
    "Maker Weekly - 2026-10-17 - Issue 2.pdf"
  );
  expect(existsSync(second)).toBe(true);

  // an HTML login page served as ".pdf" is refused, never imported
  await download("Issue 1");
  await until(async () =>
    Boolean((await detail(publicationId)).issues.find((i) => i.title === "Issue 1")?.lastError)
  );
  expect((await detail(publicationId)).issues.find((i) => i.title === "Issue 1")).toMatchObject({
    fileAssetId: null,
    lastError: expect.stringMatching(/not a PDF, EPUB or CBZ/),
  });

  // keep only the newest issue: importing Issue 3 recycles Issue 2 through the journal
  expect(
    (await call("PUT", `/periodicals/${publicationId}`, { retentionKeepLatest: 1 })).statusCode
  ).toBe(200);
  await download("Issue 3");
  await until(async () => {
    const issues = (await detail(publicationId)).issues;
    return Boolean(
      issues.find((i) => i.title === "Issue 3")?.fileAssetId &&
      !issues.find((i) => i.title === "Issue 2")?.fileAssetId
    );
  });
  expect(existsSync(second)).toBe(false);
  expect((await detail(publicationId)).issues.find((i) => i.title === "Issue 2")).toMatchObject({
    monitored: false,
    wanted: false,
  });
  const list = (await call("GET", "/periodicals")).json() as {
    publications: {
      downloaded: number;
      latestIssue: { title: string; downloaded: boolean } | null;
      recentIssueDates: string[];
    }[];
  };
  expect(list.publications[0]).toMatchObject({ downloaded: 1 });
  // OM107 — the card can show the newest issue without opening the publication
  expect(list.publications[0]!.latestIssue).toMatchObject({ title: "Issue 3", downloaded: true });
  // OM112 — the card reads its rhythm from the newest dated issues, newest first
  const dates = list.publications[0]!.recentIssueDates;
  expect(dates.length).toBeGreaterThan(0);
  expect([...dates].sort().reverse()).toEqual(dates);
});

it("fetches the newest issue automatically through the shared monitor backfill", async () => {
  const created = await call("POST", "/periodicals", {
    feedUrl: `${base}/second.rss`,
    backfill: "newest",
    backfillNewest: 1,
  });
  expect(created.statusCode, created.body).toBe(201);
  const { publicationId, sourceId } = created.json() as { publicationId: string; sourceId: string };
  await runtime.monitor.runBackfill(sourceId);
  await until(async () =>
    Boolean((await detail(publicationId)).issues.find((i) => i.title === "Issue 3")?.fileAssetId)
  );
  // only the newest one was acquired; older issues stay wanted for an explicit choice
  const issues = (await detail(publicationId)).issues;
  expect(issues.filter((issue) => issue.fileAssetId)).toHaveLength(1);
  // marking a skipped back issue wanted queues it without waiting for the hourly sweep
  const older = issues.find((issue) => issue.title === "Issue 2")!;
  expect(older).toMatchObject({ monitored: false, wanted: false });
  const want = await call(
    "POST",
    `/periodicals/${publicationId}/issues/${older.identityId}/monitor`,
    {
      monitored: true,
    }
  );
  expect(want.statusCode, want.body).toBe(200);
  await until(async () =>
    Boolean((await detail(publicationId)).issues.find((i) => i.title === "Issue 2")?.fileAssetId)
  );
});
