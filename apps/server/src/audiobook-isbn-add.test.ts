import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

describe.each(await testDialects())("Audiobook Add canonical ISBN intent [$name]", ({ create }) => {
  let ctx: TestDbContext;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let runtime: ReturnType<typeof createRuntime>;
  let folder: string;
  let cookie: string;
  const prefix = "mediarr-isbn-add-";
  const tempRoot = path.resolve(tmpdir());
  const payload = {
    author: "ISBN Add fixture author",
    title: "ISBN Add fixture Work",
    narrators: ["ISBN Add fixture narrator"],
    language: "en",
    abridged: false,
    isbn: "0-306-40615-2",
  };

  beforeEach(async () => {
    ctx = await create();
    folder = await mkdtemp(path.join(tempRoot, prefix));
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: folder,
      MEDIARR_LOG_LEVEL: "fatal",
    });
    runtime = createRuntime(ctx.handle.db, { dataDir: folder, appConfig: config });
    app = await buildApp({
      config,
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(folder, "no-web"),
    });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    expect(setup.statusCode, setup.body).toBe(200);
    cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
    await runtime.mode.setObserve(false);
  });
  afterEach(async () => {
    await app?.close();
    await runtime?.stop();
    await ctx?.cleanup();
    if (folder) {
      const resolved = path.resolve(folder);
      if (path.dirname(resolved) !== tempRoot || !path.basename(resolved).startsWith(prefix))
        throw new Error("Unsafe ISBN Add fixture cleanup");
      await rm(resolved, { recursive: true, force: true });
    }
  });
  const add = (body = payload) =>
    app.inject({ method: "POST", url: "/api/v1/audiobooks", headers: { cookie }, payload: body });
  async function snapshot() {
    const db = ctx.handle.db;
    return {
      identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
      authors: await db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
      works: await db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
      books: await db.selectFrom("book_editions").selectAll().orderBy("id").execute(),
      audio: await db.selectFrom("audiobook_editions").selectAll().orderBy("identity_id").execute(),
      aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
      conflicts: await db.selectFrom("identity_conflicts").selectAll().orderBy("id").execute(),
      narrators: await db
        .selectFrom("audiobook_narrators")
        .selectAll()
        .orderBy("edition_identity_id")
        .orderBy("position")
        .execute(),
      assets: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
      jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
    };
  }

  it("retains a same-owner duplicate with equivalent valid ISBN formatting without rewriting evidence", async () => {
    const first = await add();
    expect(first.statusCode, first.body).toBe(201);
    const before = await snapshot();
    const repeated = await add({ ...payload, isbn: "9780306406157" });
    expect(repeated.statusCode, repeated.body).toBe(200);
    expect(repeated.json()).toMatchObject({ editionId: first.json().editionId, duplicate: true });
    expect(await snapshot()).toEqual(before);
    expect(before.audio[0]!.isbn).toBe(payload.isbn);
  });

  it("never acknowledges a different requested ISBN as an accepted duplicate", async () => {
    const first = await add();
    expect(first.statusCode, first.body).toBe(201);
    const before = await snapshot();
    const refused = await add({ ...payload, isbn: "9780765326355" });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.body).toMatch(/ISBN/i);
    expect(await snapshot()).toEqual(before);
  });

  it("validates ISBN even when the descriptive duplicate branch would otherwise short-circuit", async () => {
    expect((await add()).statusCode).toBe(201);
    const before = await snapshot();
    const refused = await add({ ...payload, isbn: "9780306406158" });
    expect(refused.statusCode, refused.body).toBe(400);
    expect(refused.body).toMatch(/ISBN/i);
    expect(await snapshot()).toEqual(before);
  });

  it("refuses a Book-owned equivalent ISBN without adopting it or leaving provisional Audio parents", async () => {
    const books = new BookRepository(ctx.handle.db);
    const author = await books.createAuthor({ name: "Existing different book author" });
    const work = await books.addWork(author, { title: "Existing different book Work" });
    await books.addEdition(work, { kind: "ebook", isbn: "9780306406157" });
    const before = await snapshot();
    const refused = await add();
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.body).toMatch(/ISBN/i);
    expect(await snapshot()).toEqual(before);
  });
});
