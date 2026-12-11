import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { BookRepository } from "@mediarr/domain";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { projectBookEditionFacts, readBookEditionFacts } from "./services/bookEditionFacts.js";

const editionFacts = { version: 1, provider: "openlibrary", providerEditionId: "OL7353617M", isbns: ["9780140328721"],
  publisher: "Puffin", publishDate: "2007-09-06", pageCount: 96, cover: "https://covers.openlibrary.org/b/id/12345-L.jpg", originalTitle: "The original title", translators: null };
it("refreshes exact edition facts, keeps manual credits and fences Observe/current actor/CAS/ISBN drift without changing files or canonical metadata", async () => {
  const context = await createSqliteTestDb(), db = context.handle.db, directory = await mkdtemp(path.join(tmpdir(), "mediarr-edition-facts-"));
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_LOG_LEVEL: "error", MEDIARR_DATA_DIR: directory });
  const fetch = vi.fn(async () => ({ fields: { editionBibliography: editionFacts }, confidence: 1 }));
  const runtime = createRuntime(db, { dataDir: directory, appConfig: config, testOpenLibraryProvider: { key: "openlibrary", domains: ["book", "audiobook"], fetch } });
  const app = await buildApp({ config, dbHandle: context.handle, runtime });
  try {
    await app.ready(); const books = new BookRepository(db), author = await books.createAuthor({ name: "Fixture Author" }), work = await books.addWork(author, { title: "Fixture Work" });
    const edition = await books.addEdition(work, { kind: "ebook", isbn: "9780140328721", language: "nl" });
    const other = await books.addEdition(work, { kind: "ebook", isbn: "9780441013593", language: "en" });
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "disposable-edition-facts-password" } });
    const cookie = `mediarr_session=${setup.cookies.find(entry => entry.name === "mediarr_session")!.value}`;
    const refresh = `/api/v1/books/editions/${edition}/bibliography/refresh`, credits = `/api/v1/books/editions/${edition}/translation-credits`;
    // Explicit Observe fixture: migration 0319 initializes fresh databases in normal mode.
    await runtime.mode.setObserve(true);
    expect((await app.inject({ method: "POST", url: refresh, headers: { cookie }, payload: {} })).statusCode).toBe(503);
    expect(fetch).not.toHaveBeenCalled(); await runtime.mode.setObserve(false);
    const result = await app.inject({ method: "POST", url: refresh, headers: { cookie }, payload: {} });
    expect(result.statusCode, result.body).toBe(200); const facts = result.json().bibliographicFacts;
    expect(facts).toMatchObject({ publisher: "Puffin", year: 2007, pageCount: 96, originalTitle: "The original title", translators: null });
    expect(fetch).toHaveBeenCalledWith({ domain: "book", aliasValue: "edition-isbn:9780140328721" }, expect.anything());
    expect((await readBookEditionFacts(db, other)).publisher).toBeNull();
    const cover = await app.inject({ method: "GET", url: facts.coverUrl, headers: { cookie } });
    expect(cover.statusCode, cover.body).toBe(302); expect(cover.headers.location).toMatch(/^\/api\/v1\/artwork\/search\//);
    const manual = await app.inject({ method: "PUT", url: credits, headers: { cookie }, payload: { expectedRevision: facts.revision, originalTitle: "Reviewed original", translators: ["Reviewed Translator"] } });
    expect(manual.statusCode, manual.body).toBe(200); expect(manual.json().bibliographicFacts).toMatchObject({ originalTitle: "Reviewed original", translators: ["Reviewed Translator"], creditsSourceProvider: "manual" });
    expect((await app.inject({ method: "PUT", url: credits, headers: { cookie }, payload: { expectedRevision: facts.revision, originalTitle: null, translators: null } })).statusCode).toBe(409);
    const again = await app.inject({ method: "POST", url: refresh, headers: { cookie }, payload: {} });
    expect(again.statusCode, again.body).toBe(200); expect(again.json().bibliographicFacts.translators).toEqual(["Reviewed Translator"]);
    const workResponse = await app.inject({ method: "GET", url: `/api/v1/books/works/${work}`, headers: { cookie } });
    expect(workResponse.statusCode, workResponse.body).toBe(200);
    expect(workResponse.json().work.editions.find((row: { id: string }) => row.id === edition).bibliographicFacts.publisher).toBe("Puffin");
    expect(workResponse.json().work.editions.find((row: { id: string }) => row.id === other).bibliographicFacts.publisher).toBeNull();
    expect(await db.selectFrom("metadata_fields").select("field").execute()).toEqual([]);
    await db.updateTable("book_editions").set({ language: "de" }).where("id", "=", edition).execute();
    expect(await readBookEditionFacts(db, edition)).toMatchObject({ publisher: null, originalTitle: null, translators: null, coverUrl: null });
    expect((await app.inject({ method: "GET", url: facts.coverUrl, headers: { cookie } })).statusCode).toBe(404);
    const current = await books.getWork(work);
    const projection = await projectBookEditionFacts(db, work, current!.editions); expect(projection.get(other)?.pageCount).toBeNull();
    fetch.mockImplementationOnce(async () => {
      await db.updateTable("book_editions").set({ edition_name: "Changed during provider read" }).where("id", "=", edition).execute();
      return { fields: { editionBibliography: editionFacts }, confidence: 1 };
    });
    expect((await app.inject({ method: "POST", url: refresh, headers: { cookie }, payload: {} })).statusCode).toBe(409);
    expect((await readBookEditionFacts(db, edition)).publisher).toBeNull();
    fetch.mockImplementationOnce(async () => {
      await runtime.mode.setObserve(true);
      return { fields: { editionBibliography: editionFacts }, confidence: 1 };
    });
    expect((await app.inject({ method: "POST", url: refresh, headers: { cookie }, payload: {} })).statusCode).toBe(503);
    expect((await readBookEditionFacts(db, edition)).publisher).toBeNull();
    await runtime.mode.setObserve(false);
    fetch.mockImplementationOnce(async () => {
      await db.updateTable("users").set({ disabled_at: new Date().toISOString() }).where("id", "=", setup.json().user.id).execute();
      return { fields: { editionBibliography: editionFacts }, confidence: 1 };
    });
    expect((await app.inject({ method: "POST", url: refresh, headers: { cookie }, payload: {} })).statusCode).toBe(403);
    expect((await readBookEditionFacts(db, edition)).publisher).toBeNull();
  } finally { await app.close(); await context.cleanup(); await rm(directory, { recursive: true, force: true }); }
}, 60_000);
