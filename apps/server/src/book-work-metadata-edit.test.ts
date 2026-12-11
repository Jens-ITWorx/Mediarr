import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { nowIso, sql } from "@mediarr/database";
import { loadConfig } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import {
  BookRepository,
  FileAssetRepository,
  MetadataRepository,
  getLibraryMetadata,
  saveLibraryMetadata,
} from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

for (const dialect of await testDialects()) {
  describe(`Book Work metadata Edit [${dialect.name}]`, () => {
    it("edits canonical Work fields with CAS, manual locks, edition evidence separation and effect gates", async () => {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-book-edit-"));
      const db = ctx.handle.db;
      const runtime = createRuntime(db, { dataDir: dir });
      const app = await buildApp({
        config: loadConfig({
          MEDIARR_ENV: "test",
          MEDIARR_DATA_DIR: dir,
          MEDIARR_LOG_LEVEL: "error",
        }),
        dbHandle: ctx.handle,
        runtime,
        webDistDir: path.join(dir, "no-dist"),
      });
      try {
        await app.ready();
        const setup = await app.inject({
          method: "POST",
          url: "/api/v1/auth/setup",
          payload: { username: "admin", password: "correct-horse-battery" },
        });
        const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
        const books = new BookRepository(db);
        const author = await books.createAuthor({ name: "Shared Author" });
        const id = await books.addWork(author, { title: "Canonical Work", firstPublishedYear: 0 });
        const sibling = await books.addWork(author, {
          title: "Sibling Work",
          firstPublishedYear: 1960,
        });
        const edition = await books.addEdition(id, {
          kind: "ebook",
          isbn: "9780547773742",
          language: "en",
          editionName: "2026 illustrated edition",
        });
        const filePath = path.join(dir, "synthetic-book.epub");
        const bytes = Buffer.from("disposable Book Edit fixture");
        writeFileSync(filePath, bytes);
        const asset = await new FileAssetRepository(db).upsertByPath({
          path: filePath,
          sizeBytes: bytes.length,
        });
        await books.attachFormatAsset(edition, asset.id, "epub");
        await runtime.ownership.ingestLibraryFile(asset.id, filePath);
        await runtime.bookMonitoring.setTargets(id, [
          { format: "epub", editionId: edition },
          { format: "pdf" },
        ]);
        const metadata = new MetadataRepository(db);
        await metadata.setField(id, "title", "Edition-specific title", { provider: "epub-opf" });
        await metadata.setField(id, "year", 2026, { provider: "epub-opf" });
        const preserved = async () => ({
          authors: await db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
          sibling: await books.getWork(sibling),
          editions: await db.selectFrom("book_editions").selectAll().orderBy("id").execute(),
          targets: await db.selectFrom("book_format_targets").selectAll().orderBy("id").execute(),
          mappings: await db.selectFrom("edition_format_assets").selectAll().execute(),
          assets: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
          claims: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
          jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
        });
        const before = await preserved();
        const endpoint = `/api/v1/library/book/${id}/metadata`;
        const get = () => app.inject({ method: "GET", url: endpoint, headers: { cookie } });
        const put = (revision: string, changes: unknown) =>
          app.inject({
            method: "PUT",
            url: endpoint,
            headers: { cookie },
            payload: { expectedRevision: revision, changes },
          });
        const initialResponse = await get();
        expect(initialResponse.statusCode, initialResponse.body).toBe(200);
        const initial = initialResponse.json();
        expect(initial).toMatchObject({
          domain: "book",
          title: "Canonical Work",
          year: 0,
          fields: { title: { value: "Edition-specific title" }, year: null },
        });
        // Legacy year 0 remains reviewable: a title-only edit must not rewrite it.
        const titleSave = await put(initial.revision, { title: "Corrected Work" });
        expect(titleSave.statusCode, titleSave.body).toBe(200);
        expect(titleSave.json()).toMatchObject({ title: "Corrected Work", year: 0 });
        const saved = await put(titleSave.json().revision, { year: 1968 });
        expect(saved.statusCode, saved.body).toBe(200);
        let current = saved.json();
        expect(current).toMatchObject({
          title: "Corrected Work",
          year: 1968,
          fields: {
            title: { locked: true, sourceProvider: "manual" },
            year: { field: "firstPublishedYear", value: 1968, locked: true },
          },
        });
        expect(await books.getWork(id)).toMatchObject({
          title: "Corrected Work",
          firstPublishedYear: 1968,
        });
        expect(
          (
            await app.inject({
              method: "GET",
              url: `/api/v1/books/works/${id}`,
              headers: { cookie },
            })
          ).json()
        ).toMatchObject({ work: { title: "Corrected Work", firstPublishedYear: 1968 } });
        expect((await metadata.getField(id, "year"))?.value).toBe(2026);
        await metadata.setField(id, "title", "Another edition title", { provider: "epub-opf" });
        await metadata.setField(id, "year", 2027, { provider: "epub-opf" });
        expect(await books.getWork(id)).toMatchObject({
          title: "Corrected Work",
          firstPublishedYear: 1968,
        });
        expect(await metadata.getCandidates(id, "title")).toEqual([
          expect.objectContaining({ value: "Another edition title" }),
        ]);
        expect((await put(initial.revision, { title: "Stale" })).statusCode).toBe(409);
        current = (await get()).json();
        for (const changes of [
          { title: " " },
          { year: 0 },
          { year: 1968.5 },
          { authorIdentityId: sibling },
          { isbn: "other" },
          {},
        ]) {
          expect((await put(current.revision, changes)).statusCode).toBe(400);
          expect((await get()).json()).toEqual(current);
        }
        const unlock = await app.inject({
          method: "DELETE",
          url: `${endpoint}/locks/title`,
          headers: { cookie },
          payload: { expectedRevision: current.revision },
        });
        expect(unlock.statusCode).toBe(200);
        await metadata.setField(id, "title", "Unlocked edition evidence", { provider: "epub-opf" });
        expect((await books.getWork(id))?.title).toBe("Corrected Work");
        current = (await get()).json();
        const yearUnlock = await app.inject({
          method: "DELETE",
          url: `${endpoint}/locks/year`,
          headers: { cookie },
          payload: { expectedRevision: current.revision },
        });
        expect(yearUnlock.statusCode, yearUnlock.body).toBe(200);
        expect(yearUnlock.json()).toMatchObject({
          year: 1968,
          fields: { year: { field: "firstPublishedYear", locked: false } },
        });
        expect((await metadata.getField(id, "year"))?.value).toBe(2027);
        expect((await put(current.revision, { year: null })).statusCode).toBe(409);
        const cleared = await put(yearUnlock.json().revision, { year: null });
        expect(cleared.statusCode, cleared.body).toBe(200);
        expect(cleared.json()).toMatchObject({
          year: null,
          fields: { year: { value: null, locked: true } },
        });
        expect((await books.getWork(id))?.firstPublishedYear).toBeNull();
        const library = (
          await app.inject({ method: "GET", url: "/api/v1/books/authors", headers: { cookie } })
        ).json();
        expect(
          library.authors.find((a: { identityId: string }) => a.identityId === author).works
        ).toContainEqual(
          expect.objectContaining({ identityId: id, title: "Corrected Work", year: null })
        );
        current = (await get()).json();
        expect(
          (
            await app.inject({
              method: "GET",
              url: `/api/v1/library/movie/${id}/metadata`,
              headers: { cookie },
            })
          ).statusCode
        ).toBe(404);
        await db
          .updateTable("users")
          .set({ role: "user" })
          .where("username", "=", "admin")
          .execute();
        expect((await put(current.revision, { title: "Viewer" })).statusCode).toBe(403);
        await db
          .updateTable("users")
          .set({ role: "admin" })
          .where("username", "=", "admin")
          .execute();
        await app.inject({
          method: "PUT",
          url: "/api/v1/operations/observe",
          headers: { cookie },
          payload: { enabled: true },
        });
        expect((await put(current.revision, { title: "Observe" })).statusCode).toBe(503);
        expect(
          (
            await app.inject({
              method: "DELETE",
              url: `${endpoint}/locks/year`,
              headers: { cookie },
              payload: { expectedRevision: current.revision },
            })
          ).statusCode
        ).toBe(503);
        expect((await get()).json()).toEqual(current);
        expect(await preserved()).toEqual(before);
        expect(readFileSync(filePath)).toEqual(bytes);
      } finally {
        await runtime.stop();
        await app.close();
        await ctx.cleanup();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it.each(["second-field", "projection"] as const)(
      "rolls back actual %s failure",
      async (failure) => {
        const ctx = await dialect.create();
        try {
          const db = ctx.handle.db;
          const books = new BookRepository(db);
          const author = await books.createAuthor({ name: "Rollback Author" });
          const id = await books.addWork(author, { title: "Original", firstPublishedYear: 1968 });
          const initial = await getLibraryMetadata(db, "book", id);
          if (dialect.name === "sqlite") {
            await sql
              .raw(
                failure === "second-field"
                  ? "CREATE TRIGGER fixture_failure BEFORE INSERT ON metadata_fields WHEN NEW.field = 'firstPublishedYear' BEGIN SELECT RAISE(ABORT, 'fixture write rejection'); END"
                  : "CREATE TRIGGER fixture_failure BEFORE UPDATE ON works WHEN NEW.title <> OLD.title BEGIN SELECT RAISE(ABORT, 'fixture write rejection'); END"
              )
              .execute(db);
          } else {
            await sql
              .raw(
                failure === "second-field"
                  ? "CREATE FUNCTION fixture_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.field = 'firstPublishedYear' THEN RAISE EXCEPTION 'fixture write rejection'; END IF; RETURN NEW; END; $$"
                  : "CREATE FUNCTION fixture_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.title IS DISTINCT FROM OLD.title THEN RAISE EXCEPTION 'fixture write rejection'; END IF; RETURN NEW; END; $$"
              )
              .execute(db);
            await sql
              .raw(
                failure === "second-field"
                  ? "CREATE TRIGGER fixture_failure BEFORE INSERT ON metadata_fields FOR EACH ROW EXECUTE FUNCTION fixture_failure()"
                  : "CREATE TRIGGER fixture_failure BEFORE UPDATE ON works FOR EACH ROW EXECUTE FUNCTION fixture_failure()"
              )
              .execute(db);
          }
          await expect(
            saveLibraryMetadata(db, "book", id, initial.revision, {
              title: "Must roll back",
              year: 1970,
            })
          ).rejects.toThrow("fixture write rejection");
          expect(await getLibraryMetadata(db, "book", id)).toEqual(initial);
          expect(await new MetadataRepository(db).getField(id, "title")).toBeNull();
        } finally {
          await ctx.cleanup();
        }
      }
    );

    it("admits one concurrent reviewed save and fences author/monitor changes", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const books = new BookRepository(db);
        const author = await books.createAuthor({ name: "Original Author" });
        const id = await books.addWork(author, { title: "Original", firstPublishedYear: 1968 });
        const initial = await getLibraryMetadata(db, "book", id);
        const results = await Promise.allSettled([
          saveLibraryMetadata(db, "book", id, initial.revision, { title: "First", year: 1970 }),
          saveLibraryMetadata(db, "book", id, initial.revision, { title: "Second", year: 1980 }),
        ]);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(results.find((r) => r.status === "rejected")).toMatchObject({
          reason: { statusCode: 409 },
        });
        const current = await getLibraryMetadata(db, "book", id);
        expect([
          { title: "First", year: 1970 },
          { title: "Second", year: 1980 },
        ]).toContainEqual({ title: current.title, year: current.year });
        const otherAuthor = await books.createAuthor({ name: "New Author" });
        await db
          .updateTable("works")
          .set({ author_identity_id: otherAuthor, monitored: 0 })
          .where("identity_id", "=", id)
          .execute();
        await expect(
          saveLibraryMetadata(db, "book", id, current.revision, { title: "Stale authority" })
        ).rejects.toMatchObject({ statusCode: 409 });
        const after = await getLibraryMetadata(db, "book", id);
        // The generic manual-field API retains provenance but cannot bypass canonical Work CAS.
        await new MetadataRepository(db).setField(id, "title", "Unreviewed manual evidence", {
          provider: "manual",
        });
        await new MetadataRepository(db).setField(id, "firstPublishedYear", 2025, {
          provider: "manual",
        });
        expect(await books.getWork(id)).toMatchObject({
          title: after.title,
          firstPublishedYear: after.year,
        });
      } finally {
        await ctx.cleanup();
      }
    });

    it("refuses an ambiguous Work/Movie identity without changing either authority", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const books = new BookRepository(db);
        const author = await books.createAuthor({ name: "Ambiguous Author" });
        const id = await books.addWork(author, { title: "Work", firstPublishedYear: 1968 });
        const initial = await getLibraryMetadata(db, "book", id);
        await db
          .insertInto("movies")
          .values({
            identity_id: id,
            title: "Movie",
            sort_title: "movie",
            year: 2020,
            status: "unknown",
            monitored: 1,
            monitor_policy: null,
            representation_profile_id: null,
            added_at: nowIso(),
            updated_at: nowIso(),
          })
          .execute();
        await expect(
          saveLibraryMetadata(db, "book", id, initial.revision, { title: "Ambiguous change" })
        ).rejects.toMatchObject({ statusCode: 409 });
        expect(await getLibraryMetadata(db, "book", id)).toEqual(initial);
        expect(
          (
            await db
              .selectFrom("movies")
              .select("title")
              .where("identity_id", "=", id)
              .executeTakeFirstOrThrow()
          ).title
        ).toBe("Movie");
      } finally {
        await ctx.cleanup();
      }
    });
  });
}
