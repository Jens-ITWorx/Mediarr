import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { AudioProbeRunner } from "@mediarr/audiobooks";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * M39 runtime composition: create an audiobook edition → import staged files via the durable job →
 * the shared Representation contract reports it → publish the completed folder to a (mock) Audiobookshelf
 * via the ONE shared publisher → the same publisher closes the M38 podcast residual.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let abs: Server;
let absUrl: string;
const absCalls: { url: string; method: string }[] = [];
const probeMap = new Map<string, string>();

const probeRunner: AudioProbeRunner = async (filePath) => {
  const j = probeMap.get(path.basename(filePath));
  if (!j) throw new Error(`no probe for ${path.basename(filePath)}`);
  return j;
};

function ffprobeJson(o: {
  codec?: string;
  format?: string;
  duration?: number;
  tags?: Record<string, string>;
}): string {
  return JSON.stringify({
    format: {
      format_name: o.format ?? "mp3",
      duration: String(o.duration ?? 600),
      bit_rate: "128000",
      tags: o.tags ?? {},
    },
    streams: [
      {
        codec_type: "audio",
        codec_name: o.codec ?? "mp3",
        channels: 2,
        duration: String(o.duration ?? 600),
        tags: {},
      },
    ],
    chapters: [],
  });
}

const LIBS = {
  libraries: [
    {
      id: "lib-books",
      name: "Audiobooks",
      mediaType: "book",
      folders: [{ fullPath: "/absbooks" }],
    },
    { id: "lib-pods", name: "Podcasts", mediaType: "podcast", folders: [{ fullPath: "/abspods" }] },
  ],
};

async function api(method: string, url: string, body?: unknown) {
  return app.inject({
    method: method as "GET",
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(body ? { payload: body as object } : {}),
  });
}

async function waitJob(jobId: string): Promise<string> {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const row = await dbCtx.handle.db
      .selectFrom("jobs")
      .select(["status"])
      .where("id", "=", jobId)
      .executeTakeFirst();
    if (
      row &&
      (row.status === "succeeded" || row.status === "failed" || row.status === "cancelled")
    )
      return row.status;
    await new Promise((r) => setTimeout(r, 40));
  }
  return "timeout";
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-ab-e2e-"));
  mkdirSync(path.join(tmp, "staging"), { recursive: true });
  abs = createServer((req, res) => {
    absCalls.push({ url: req.url ?? "", method: req.method ?? "" });
    res.writeHead(200, { "content-type": "application/json" });
    if ((req.url ?? "").endsWith("/status"))
      return res.end(JSON.stringify({ serverVersion: "2.17.0", isInit: true }));
    if ((req.url ?? "").includes("/items"))
      return res.end(
        JSON.stringify({
          results: [
            { id: "abs-item-1", path: "/absbooks/Brandon Sanderson/Stormlight/The Way of Kings" },
          ],
        })
      );
    if ((req.url ?? "").endsWith("/api/libraries")) return res.end(JSON.stringify(LIBS));
    return res.end(JSON.stringify({ success: true }));
  });
  await new Promise<void>((r) => abs.listen(0, "127.0.0.1", r));
  absUrl = `http://127.0.0.1:${(abs.address() as { port: number }).port}`;

  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
  });
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 25,
    dataDir: tmp,
    appConfig: { allowPrivateHosts: ["127.0.0.1"] },
    audiobookProbeRunner: probeRunner,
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
  const normal = await api("PUT", "/operations/observe", { enabled: false });
  expect(normal.statusCode, normal.body).toBe(200);
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  abs.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("audiobook edition → import → representation → publish (shared Audiobookshelf publisher)", () => {
  let integrationId: string;
  let editionId: string;
  const abRoot = () => path.join(tmp, "media", "audiobooks");

  it("registers an Audiobookshelf integration (API key redacted on read)", async () => {
    const res = await api("POST", "/integrations", {
      kind: "audiobookshelf",
      name: "ABS",
      settings: {
        url: absUrl,
        apiKey: "abs_secret",
        pathMappings: [
          { mediarrPath: abRoot(), absPath: "/absbooks" },
          { mediarrPath: path.join(tmp, "media", "podcasts"), absPath: "/abspods" },
        ],
      },
    });
    expect(res.statusCode).toBe(201);
    integrationId = res.json().id;
    const list = await api("GET", "/integrations");
    const abs = (
      list.json().integrations as { id: string; settings: Record<string, unknown> }[]
    ).find((i) => i.id === integrationId)!;
    expect(abs.settings.apiKey).toBe("•••"); // redacted, never the real key
  });

  it("creates an edition and imports staged multi-file MP3s via the durable job", async () => {
    const ed = await api("POST", "/audiobooks", {
      author: "Brandon Sanderson",
      title: "The Way of Kings",
      series: "Stormlight",
      seriesPosition: 1,
      narrators: ["Michael Kramer", "Kate Reading"],
      language: "en",
      identifiers: [{ type: "audible-asin", value: "B0036WYCB2", provider: "audible" }],
    });
    expect(ed.statusCode).toBe(201);
    editionId = ed.json().editionId;

    const files = ["swk-1.mp3", "swk-2.mp3"].map((name, i) => {
      const p = path.join(tmp, "staging", name);
      writeFileSync(p, Buffer.from(`audio-${name}`));
      probeMap.set(name, ffprobeJson({ duration: 600, tags: { track: String(i + 1) } }));
      return p;
    });
    const imp = await api("POST", `/audiobooks/${editionId}/import`, { sourceFiles: files });
    expect(imp.statusCode).toBe(202);
    expect(await waitJob(imp.json().jobId)).toBe("succeeded");

    // the SHARED representation contract reports a present multi-file representation
    const reps = await api("GET", `/audiobooks/${editionId}/representations`);
    const list = reps.json().representations as {
      domain: string;
      status: string;
      detail: { partCount: number };
      actions: { m4b?: boolean; publish?: boolean };
    }[];
    expect(list).toHaveLength(1);
    expect(list[0]!.domain).toBe("audiobook");
    expect(list[0]!.status).toBe("present");
    expect(list[0]!.detail.partCount).toBe(2);
    expect(list[0]!.actions.publish).toBe(true);
    expect(list[0]!.actions.m4b).toBe(true); // multi-file → M4B offered
  });

  it("publishes the completed folder to Audiobookshelf (map → scan → reconcile) after placement", async () => {
    absCalls.length = 0;
    const pub = await api("POST", `/audiobooks/${editionId}/publish`, { integrationId });
    expect(pub.statusCode).toBe(202);
    expect(await waitJob(pub.json().jobId)).toBe("succeeded");
    // the book library was scanned (never a delete/re-add)
    expect(absCalls.some((c) => c.url.includes("/lib-books/scan") && c.method === "POST")).toBe(
      true
    );
    expect(absCalls.some((c) => c.method === "DELETE")).toBe(false);
    const events = await dbCtx.handle.db
      .selectFrom("events")
      .select(["type"])
      .where("resource_ref", "=", `audiobook-edition:${editionId}`)
      .execute();
    expect(events.some((e) => e.type === "audiobook.published")).toBe(true);
  });

  it("keeps publishing jobs separate per target and rejects disabled targets", async () => {
    const second = await api("POST", "/integrations", {
      kind: "audiobookshelf",
      name: "Second ABS",
      settings: {
        url: absUrl,
        apiKey: "second-secret",
        pathMappings: [{ mediarrPath: abRoot(), absPath: "/absbooks" }],
      },
    });
    expect(second.statusCode).toBe(201);
    const targetId = second.json().id as string;
    const first = await api("POST", `/audiobooks/${editionId}/publish`, { integrationId });
    const other = await api("POST", `/audiobooks/${editionId}/publish`, {
      integrationId: targetId,
    });
    expect(other.statusCode).toBe(202);
    expect(other.json().jobId).not.toBe(first.json().jobId);
    expect(await waitJob(other.json().jobId)).toBe("succeeded");
    await dbCtx.handle.db
      .updateTable("integrations")
      .set({ enabled: 0 })
      .where("id", "=", targetId)
      .execute();
    expect(
      (await api("POST", `/audiobooks/${editionId}/publish`, { integrationId: targetId }))
        .statusCode
    ).toBe(400);
    expect(
      (await api("POST", `/audiobooks/${editionId}/publish`, { integrationId: "unknown" }))
        .statusCode
    ).toBe(400);
  });

  it("closes the M38 podcast residual: the SAME publisher scans the podcast library", async () => {
    absCalls.length = 0;
    const jobId = await runtime.engine.enqueue("podcasts.publish", {
      episodeId: "ep-1",
      integrationId,
      folder: path.join(tmp, "media", "podcasts", "The Daily"),
    });
    expect(await waitJob(jobId)).toBe("succeeded");
    expect(absCalls.some((c) => c.url.includes("/lib-pods/scan") && c.method === "POST")).toBe(
      true
    );
    const events = await dbCtx.handle.db
      .selectFrom("events")
      .select(["type"])
      .where("resource_ref", "=", "podcast-episode:ep-1")
      .execute();
    expect(events.some((e) => e.type === "podcast.published")).toBe(true);
  });
});
