import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let ctx: TestDbContext, app: FastifyInstance, runtime: Runtime, directory: string, cookie: string;
let repo: AudiobookRepository;
beforeAll(async () => {
  directory = mkdtempSync(path.join(tmpdir(), "mediarr-audio-request-identity-"));
  ctx = await createSqliteTestDb();
  repo = new AudiobookRepository(ctx.handle.db);
  runtime = createRuntime(ctx.handle.db, { dataDir: directory });
  await runtime.engine.stop();
  app = await buildApp({
    config: loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: directory,
      MEDIARR_LOG_LEVEL: "error",
    }),
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(directory, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
  const normal = await app.inject({
    method: "PUT",
    url: "/api/v1/operations/observe",
    headers: { cookie },
    payload: { enabled: false },
  });
  expect(normal.statusCode, normal.body).toBe(200);
});
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await ctx.cleanup();
  rmSync(directory, { recursive: true, force: true });
});

it("reuses a minimal parsed request without adding omitted options to its durable payload", async () => {
  const author = await repo.findOrCreateAuthor({ name: "Minimal request author" });
  const work = await repo.findOrCreateWork(author, { title: "Minimal request work" });
  const editionId = await repo.createEdition({ workIdentityId: work });
  const payload = { sourceFiles: [path.join(directory, "minimal.mp3")] };
  const request = (body: object) =>
    app.inject({
      method: "POST",
      url: `/api/v1/audiobooks/${editionId}/import`,
      headers: { cookie },
      payload: body,
    });
  const first = await request(payload);
  const repeated = await request({ ignoredUiField: "not part of accepted input", ...payload });
  expect(first.statusCode, first.body).toBe(202);
  expect(repeated.statusCode, repeated.body).toBe(202);
  const id = first.json<{ jobId: string }>().jobId;
  expect(repeated.json<{ jobId: string }>().jobId).toBe(id);
  const row = await ctx.handle.db
    .selectFrom("jobs")
    .select("payload")
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  expect(JSON.parse(row.payload)).toEqual({ editionId, ...payload });
});

it("does not rewrite or adopt a retained active legacy-key job into the new request namespace", async () => {
  const author = await repo.findOrCreateAuthor({ name: "Legacy request author" });
  const work = await repo.findOrCreateWork(author, { title: "Legacy request work" });
  const editionId = await repo.createEdition({ workIdentityId: work });
  const payload = { sourceFiles: [path.join(directory, "legacy.mp3")] };
  const legacyId = await runtime.engine.enqueue(
    "audiobooks.import",
    { editionId, ...payload },
    { idempotencyKey: `ab-import:${editionId}:1` }
  );
  const before = await ctx.handle.db
    .selectFrom("jobs")
    .selectAll()
    .where("id", "=", legacyId)
    .executeTakeFirstOrThrow();
  const response = await app.inject({
    method: "POST",
    url: `/api/v1/audiobooks/${editionId}/import`,
    headers: { cookie },
    payload,
  });
  expect(response.statusCode, response.body).toBe(202);
  expect(response.json<{ jobId: string }>().jobId).not.toBe(legacyId);
  expect(
    await ctx.handle.db
      .selectFrom("jobs")
      .selectAll()
      .where("id", "=", legacyId)
      .executeTakeFirstOrThrow()
  ).toEqual(before);
  expect(await ctx.handle.db.selectFrom("import_plans").select("id").execute()).toEqual([]);
  expect(await ctx.handle.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
});

it.each(["sourceFiles", "quality", "description", "asin"] as const)(
  "queues a distinct durable request when %s changes despite an equal file count",
  async (changed) => {
    const author = await repo.findOrCreateAuthor({ name: "Request identity author" });
    const work = await repo.findOrCreateWork(author, { title: `Request identity ${changed}` });
    const editionId = await repo.createEdition({ workIdentityId: work });
    const first = {
      sourceFiles: [path.join(directory, "a.mp3")],
      quality: "original",
      description: "first description",
      asin: "B000000001",
    };
    const second = {
      ...first,
      [changed]:
        changed === "sourceFiles"
          ? [path.join(directory, "b.mp3")]
          : changed === "quality"
            ? "reviewed quality"
            : changed === "description"
              ? "second description"
              : "B000000002",
    };
    const enqueue = async (body: unknown) => {
      const response = await app.inject({
        method: "POST",
        url: `/api/v1/audiobooks/${editionId}/import`,
        headers: { cookie },
        payload: body as object,
      });
      expect(response.statusCode, response.body).toBe(202);
      return response.json<{ jobId: string }>().jobId;
    };
    const firstId = await enqueue(first);
    const secondId = await enqueue(second);
    expect(secondId).not.toBe(firstId);
    // Property insertion order must not turn an identical parsed request into a third intent.
    expect(
      await enqueue({
        asin: second.asin,
        description: second.description,
        quality: second.quality,
        sourceFiles: second.sourceFiles,
      })
    ).toBe(secondId);
    const jobs = await ctx.handle.db
      .selectFrom("jobs")
      .select(["id", "payload", "status", "idempotency_key"])
      .where("id", "in", [firstId, secondId])
      .execute();
    expect(jobs).toHaveLength(2);
    for (const [id, body] of [
      [firstId, first],
      [secondId, second],
    ] as const) {
      const job = jobs.find((item) => item.id === id)!;
      expect(job.status).toBe("queued");
      expect(JSON.parse(job.payload)).toEqual({ editionId, ...body });
      expect(job.idempotency_key).not.toContain(directory);
    }
    expect(await ctx.handle.db.selectFrom("import_plans").select("id").execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
  }
);
