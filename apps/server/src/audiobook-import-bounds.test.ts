import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { AudiobookRepository, MAX_AUDIOBOOK_PART_COUNT } from "@mediarr/audiobooks";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let ctx: TestDbContext;
let app: FastifyInstance;
let runtime: Runtime;
let directory: string;
let cookie: string;
let editionId: string;

beforeAll(async () => {
  directory = mkdtempSync(path.join(tmpdir(), "mediarr-audio-input-bounds-"));
  ctx = await createSqliteTestDb();
  runtime = createRuntime(ctx.handle.db, { dataDir: directory });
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
  const repo = new AudiobookRepository(ctx.handle.db);
  const authorId = await repo.findOrCreateAuthor({ name: "Bounded synthetic author" });
  const workId = await repo.findOrCreateWork(authorId, { title: "Bounded synthetic work" });
  editionId = await repo.createEdition({ workIdentityId: workId });
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await ctx.cleanup();
  rmSync(directory, { recursive: true, force: true });
});

describe("Audiobook bounded admission", () => {
  it("accepts the supported count boundary without executing queued filesystem work", async () => {
    const added = await app.inject({
      method: "POST",
      url: "/api/v1/audiobooks",
      headers: { cookie },
      payload: {
        author: "Boundary synthetic author",
        title: "Boundary synthetic work",
        expectedPartCount: MAX_AUDIOBOOK_PART_COUNT,
      },
    });
    expect(added.statusCode, added.body).toBe(201);
    const { editionId: boundaryEdition } = added.json<{ editionId: string }>();
    expect(
      (await new AudiobookRepository(ctx.handle.db).getEditionRow(boundaryEdition))
        ?.expected_part_count
    ).toBe(MAX_AUDIOBOOK_PART_COUNT);
    const queued = await app.inject({
      method: "POST",
      url: `/api/v1/audiobooks/${boundaryEdition}/import`,
      headers: { cookie },
      payload: {
        sourceFiles: Array.from({ length: MAX_AUDIOBOOK_PART_COUNT }, () =>
          path.join(directory, "synthetic.mp3")
        ),
      },
    });
    expect(queued.statusCode, queued.body).toBe(202);
    expect(await ctx.handle.db.selectFrom("import_plans").select("id").execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
    expect(
      await ctx.handle.db.selectFrom("audiobook_representations").select("id").execute()
    ).toEqual([]);
  });

  it("refuses excessive expected parts before creating an identity chain", async () => {
    const before = await ctx.handle.db
      .selectFrom("media_identities")
      .selectAll()
      .orderBy("id")
      .execute();
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/audiobooks",
      headers: { cookie },
      payload: {
        author: "Excessive synthetic author",
        title: "Excessive synthetic work",
        expectedPartCount: MAX_AUDIOBOOK_PART_COUNT + 1,
      },
    });
    expect(response.statusCode, response.body).toBe(400);
    expect(
      await ctx.handle.db.selectFrom("media_identities").selectAll().orderBy("id").execute()
    ).toEqual(before);
  });

  it("refuses excessive source files before enqueueing any job", async () => {
    const before = await ctx.handle.db.selectFrom("jobs").selectAll().orderBy("id").execute();
    const response = await app.inject({
      method: "POST",
      url: `/api/v1/audiobooks/${editionId}/import`,
      headers: { cookie },
      payload: {
        sourceFiles: Array.from({ length: MAX_AUDIOBOOK_PART_COUNT + 1 }, () =>
          path.join(directory, "synthetic.mp3")
        ),
      },
    });
    expect(response.statusCode, response.body).toBe(400);
    expect(await ctx.handle.db.selectFrom("jobs").selectAll().orderBy("id").execute()).toEqual(
      before
    );
    expect(await ctx.handle.db.selectFrom("import_plans").select("id").execute()).toEqual([]);
  });
});
