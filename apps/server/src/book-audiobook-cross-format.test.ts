import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { BookRepository } from "@mediarr/domain";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

/** SN106: a book page and an audiobook page point at each other when the same work is in both. */
it("links a work's book and audiobook pages only when both forms exist", async () => {
  const ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), "mediarr-cross-format-"));
  const runtime = createRuntime(db, { dataDir: dir });
  const app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(dir, "none"),
  });
  try {
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "synthetic-cross-format" },
    });
    expect(setup.statusCode).toBe(200);
    const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    const audiobooks = new AudiobookRepository(db);
    const author = await audiobooks.findOrCreateAuthor({ name: "Cross Format Author" });
    const work = await audiobooks.findOrCreateWork(author, { title: "Cross Format Work", firstPublishedYear: 1965 });
    const edition = await audiobooks.createEdition({ workIdentityId: work, publicationDate: "2001" });
    const read = async (url: string) => {
      const response = await app.inject({ url, headers: { cookie } });
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    };
    expect((await read(`/api/v1/audiobooks/${edition}`)).alsoAsBook).toBeNull();
    expect((await read(`/api/v1/books/works/${work}`)).alsoAsAudiobook).toEqual([{ id: edition }]);

    await new BookRepository(db).addEdition(work, { kind: "ebook" });
    expect((await read(`/api/v1/audiobooks/${edition}`)).alsoAsBook).toEqual({ workId: work });

    const bookOnly = await new BookRepository(db).addWork(author, { title: "Paper Only", firstPublishedYear: 1990 });
    expect((await read(`/api/v1/books/works/${bookOnly}`)).alsoAsAudiobook).toEqual([]);
  } finally {
    await app.close();
    await ctx.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);
