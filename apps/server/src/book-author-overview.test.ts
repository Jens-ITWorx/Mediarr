import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { audiobookOwnership, ebookOwnership } from "./routes/bookAuthorOverview.js";

/** OM036 author overview with ownership per format; OM038 pseudonym links. */
let app: FastifyInstance;
let ctx: TestDbContext;
let runtime: Runtime;
let dir: string;
let cookie: string;
const ids: Record<string, string> = {};

beforeAll(async () => {
  ctx = await createSqliteTestDb();
  dir = mkdtempSync(path.join(tmpdir(), "mediarr-author-overview-"));
  const db = ctx.handle.db;
  runtime = createRuntime(db, { dataDir: dir });
  app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(dir, "none"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  await db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value: "0" }))
    .execute();
  const repo = new BookRepository(db);
  ids.author = await repo.createAuthor({ name: "Primary Author" });
  ids.alias = await repo.createAuthor({ name: "Pen Name" });
  ids.other = await repo.createAuthor({ name: "Someone Else" });
  ids.owned = await repo.addWork(ids.author, { title: "Owned Work" });
  ids.wanted = await repo.addWork(ids.author, { title: "Wanted Work" });
  ids.aliasWork = await repo.addWork(ids.alias, { title: "Alias Work" });
  await runtime.bookMonitoring.setTargets(ids.wanted, [{ format: "epub" }]);
  await new AudiobookRepository(db).createEdition({ workIdentityId: ids.owned, narrators: ["Narrator"] });
});

afterAll(async () => {
  await app.close();
  await ctx.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

describe("book author overview", () => {
  it("derives ownership per format from recorded state only", () => {
    expect(ebookOwnership([{ state: "fulfilled", monitored: 0 }])).toBe("present");
    expect(ebookOwnership([{ state: "wanted", monitored: 1 }])).toBe("wanted");
    expect(ebookOwnership([{ state: "wanted", monitored: 0 }])).toBe("none");
    expect(ebookOwnership([])).toBe("none");
    expect(audiobookOwnership([{ monitored: 1, hasRepresentation: true }])).toBe("present");
    expect(audiobookOwnership([{ monitored: 1, hasRepresentation: false }])).toBe("wanted");
    expect(audiobookOwnership([])).toBe("none");
  });

  it("lists the author's works with e-book and audiobook columns", async () => {
    const res = await app.inject({ method: "GET", url: `/api/v1/books/authors/${ids.author}/overview`, headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const byTitle = Object.fromEntries(body.works.map((w: { title: string }) => [w.title, w]));
    expect(byTitle["Wanted Work"]).toMatchObject({ ebook: "wanted", audiobook: "none" });
    expect(byTitle["Owned Work"]).toMatchObject({ ebook: "none", audiobook: "wanted" });
    expect(byTitle["Alias Work"]).toBeUndefined();
    expect(body.linkCandidates.map((a: { name: string }) => a.name)).toEqual(expect.arrayContaining(["Pen Name", "Someone Else"]));
  });

  it("links a pseudonym and shows both names' works as one overview", async () => {
    const link = await app.inject({
      method: "POST",
      url: `/api/v1/books/authors/${ids.author}/pseudonyms`,
      headers: { cookie },
      payload: { pseudonymId: ids.alias },
    });
    expect(link.statusCode).toBe(200);
    for (const viewed of [ids.author, ids.alias]) {
      const body = (await app.inject({ method: "GET", url: `/api/v1/books/authors/${viewed}/overview`, headers: { cookie } })).json();
      expect(body.author.identityId).toBe(ids.author);
      expect(body.pseudonyms).toEqual([{ identityId: ids.alias, name: "Pen Name" }]);
      const aliasWork = body.works.find((w: { title: string }) => w.title === "Alias Work");
      expect(aliasWork.publishedAs).toBe("Pen Name");
    }
  });

  it("refuses chains and self links", async () => {
    const chain = await app.inject({
      method: "POST",
      url: `/api/v1/books/authors/${ids.alias}/pseudonyms`,
      headers: { cookie },
      payload: { pseudonymId: ids.other },
    });
    expect(chain.statusCode).toBe(409);
    const self = await app.inject({
      method: "POST",
      url: `/api/v1/books/authors/${ids.other}/pseudonyms`,
      headers: { cookie },
      payload: { pseudonymId: ids.other },
    });
    expect(self.statusCode).toBe(409);
  });

  it("is blocked under deny-all and unlinks when allowed", async () => {
    await ctx.handle.db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" }))
      .execute();
    const blocked = await app.inject({ method: "DELETE", url: `/api/v1/books/authors/${ids.author}/pseudonyms/${ids.alias}`, headers: { cookie } });
    expect(blocked.statusCode).toBe(503);
    await ctx.handle.db.updateTable("app_settings").set({ value: "0" }).where("key", "=", "runtime.denyAllSideEffects").execute();
    const unlink = await app.inject({ method: "DELETE", url: `/api/v1/books/authors/${ids.author}/pseudonyms/${ids.alias}`, headers: { cookie } });
    expect(unlink.statusCode).toBe(200);
    const body = (await app.inject({ method: "GET", url: `/api/v1/books/authors/${ids.author}/overview`, headers: { cookie } })).json();
    expect(body.pseudonyms).toEqual([]);
  });
});
