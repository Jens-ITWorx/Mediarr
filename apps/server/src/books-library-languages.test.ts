import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

/** OM032 — the book library lists each work's edition languages. */
it("lists the distinct, normalised languages of a work's editions", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-book-languages-"));
  const ctx = await createSqliteTestDb();
  const runtime = createRuntime(ctx.handle.db, { dataDir: dir });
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
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    const repo = new BookRepository(ctx.handle.db);
    const author = await repo.createAuthor({ name: "Bilingual Author" });
    const work = await repo.addWork(author, { title: "Two Languages" });
    const bare = await repo.addWork(author, { title: "No Editions" });
    await repo.addEdition(work, { kind: "ebook", language: "NL" });
    await repo.addEdition(work, { kind: "audiobook", language: "en" });
    await repo.addEdition(work, { kind: "print-ref", language: "nl" });
    const list = await app.inject({ method: "GET", url: "/api/v1/books/authors", headers: { cookie } });
    expect(list.statusCode, list.body).toBe(200);
    const works = (list.json().authors as { works: { identityId: string; languages: string[] }[] }[])
      .flatMap((a) => a.works);
    expect(works.find((w) => w.identityId === work)?.languages).toEqual(["en", "nl"]);
    expect(works.find((w) => w.identityId === bare)?.languages).toEqual([]);
  } finally {
    await app.close();
    await runtime.stop();
    await ctx.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
