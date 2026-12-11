import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { sql } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { BookRepository, FileAssetRepository, MetadataRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

for (const dialect of await testDialects()) {
  describe(`Book Author metadata Edit [${dialect.name}]`, () => {
    async function fixture() {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-book-author-metadata-"));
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
        const cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
        const normal = await app.inject({
          method: "PUT",
          url: "/api/v1/operations/observe",
          headers: { cookie },
          payload: { enabled: false },
        });
        expect(normal.statusCode, normal.body).toBe(200);
        const books = new BookRepository(db);
        const authorId = await books.createAuthor({
          name: "Ursula K. Le Guin",
          sortName: "Le Guin, Ursula K.",
        });
        const otherAuthorId = await books.createAuthor({
          name: "Unrelated Author",
          sortName: "Author, Unrelated",
        });
        const workId = await books.addWork(authorId, { title: "A Wizard of Earthsea" });
        const siblingWorkId = await books.addWork(authorId, { title: "The Left Hand of Darkness" });
        const otherWorkId = await books.addWork(otherAuthorId, { title: "Unrelated Work" });
        const ebookId = await books.addEdition(workId, {
          kind: "ebook",
          isbn: "9780547773742",
          language: "en",
          editionName: "Synthetic ebook edition",
        });
        const unrelatedEditionId = await books.addEdition(otherWorkId, {
          kind: "ebook",
          isbn: "9780000000002",
        });
        const audiobook = new AudiobookRepository(db);
        const audiobookEditionId = await audiobook.createEdition({
          workIdentityId: workId,
          narrators: ["Synthetic Narrator"],
        });
        const bytes = Buffer.from("synthetic Author edit preservation fixture");
        const mediaPath = path.join(dir, "preserved-book.epub");
        writeFileSync(mediaPath, bytes);
        const asset = await new FileAssetRepository(db).upsertByPath({
          path: mediaPath,
          sizeBytes: bytes.length,
        });
        await books.attachFormatAsset(ebookId, asset.id, "epub");
        await runtime.ownership.ingestLibraryFile(asset.id, mediaPath);
        await runtime.bookMonitoring.setTargets(workId, [
          { format: "epub", editionId: ebookId },
          { format: "pdf", requirement: "optional" },
        ]);
        await runtime.bookMonitoring.setTargets(siblingWorkId, [{ format: "mobi" }]);
        await runtime.bookMonitoring.setTargets(otherWorkId, [
          { format: "pdf", editionId: unrelatedEditionId },
        ]);
        await runtime.engine.enqueue(
          "book.search",
          { resourceRef: `book-work:${workId}`, format: "pdf" },
          { idempotencyKey: "author-metadata-preserved-existing-job" }
        );

        const metadata = new MetadataRepository(db);
        const endpoint = (id = authorId) => `/api/v1/books/authors/${id}/metadata`;
        const get = (id = authorId) =>
          app.inject({ method: "GET", url: endpoint(id), headers: { cookie } });
        const put = (expectedRevision: string, changes: unknown, id = authorId) =>
          app.inject({
            method: "PUT",
            url: endpoint(id),
            headers: { cookie },
            payload: { expectedRevision, changes },
          });
        const add = (payload: unknown) =>
          app.inject({
            method: "POST",
            url: "/api/v1/books",
            headers: { cookie },
            payload: payload as object,
          });
        const snapshot = async () => ({
          identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
          aliases: await db
            .selectFrom("external_aliases")
            .selectAll()
            .orderBy("identity_id")
            .orderBy("provider")
            .orderBy("namespace")
            .execute(),
          authors: await db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
          works: await db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
          bookEditions: await db.selectFrom("book_editions").selectAll().orderBy("id").execute(),
          audioEditions: await db
            .selectFrom("audiobook_editions")
            .selectAll()
            .orderBy("identity_id")
            .execute(),
          audioNarrators: await db
            .selectFrom("audiobook_narrators")
            .selectAll()
            .orderBy("edition_identity_id")
            .orderBy("position")
            .execute(),
          audioRepresentations: await db
            .selectFrom("audiobook_representations")
            .selectAll()
            .orderBy("id")
            .execute(),
          audioParts: await db.selectFrom("audiobook_parts").selectAll().orderBy("id").execute(),
          targets: await db.selectFrom("book_format_targets").selectAll().orderBy("id").execute(),
          mappings: await db
            .selectFrom("edition_format_assets")
            .selectAll()
            .orderBy("edition_id")
            .orderBy("file_asset_id")
            .execute(),
          assets: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
          physicalFiles: await db.selectFrom("physical_files").selectAll().orderBy("id").execute(),
          claims: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
          jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
          fields: await db
            .selectFrom("metadata_fields")
            .selectAll()
            .orderBy("identity_id")
            .orderBy("field")
            .execute(),
          candidates: await db
            .selectFrom("metadata_field_candidates")
            .selectAll()
            .orderBy("identity_id")
            .orderBy("field")
            .orderBy("source_provider")
            .execute(),
          bytes: readFileSync(mediaPath).toString("hex"),
        });
        const protectedSnapshot = async () => {
          const state = await snapshot();
          return {
            identities: state.identities,
            aliases: state.aliases,
            works: state.works,
            bookEditions: state.bookEditions,
            audioEditions: state.audioEditions,
            audioNarrators: state.audioNarrators,
            audioRepresentations: state.audioRepresentations,
            audioParts: state.audioParts,
            targets: state.targets,
            mappings: state.mappings,
            assets: state.assets,
            physicalFiles: state.physicalFiles,
            claims: state.claims,
            jobs: state.jobs,
            bytes: state.bytes,
          };
        };

        return {
          app,
          add,
          audioEditionId: audiobookEditionId,
          authorId,
          books,
          cookie,
          db,
          get,
          metadata,
          otherAuthorId,
          otherWorkId,
          protectedSnapshot,
          put,
          siblingWorkId,
          snapshot,
          workId,
          async close() {
            await runtime.stop();
            await app.close();
            await ctx.cleanup();
            rmSync(dir, { recursive: true, force: true });
          },
        };
      } catch (error) {
        await runtime.stop();
        await app.close();
        await ctx.cleanup();
        rmSync(dir, { recursive: true, force: true });
        throw error;
      }
    }

    it("edits both Author fields independently and preserves provider evidence and linked media", async () => {
      const f = await fixture();
      try {
        const graphBefore = await f.protectedSnapshot();
        const authorsBefore = (await f.snapshot()).authors;
        await f.metadata.setField(f.authorId, "name", "Provider Author Name", {
          provider: "openlibrary",
          sourceId: "OL-AUTHOR-1",
          confidence: 0.91,
        });
        await f.metadata.setField(f.authorId, "sortName", "Provider Author Sort", {
          provider: "openlibrary",
          sourceId: "OL-AUTHOR-1",
          confidence: 0.91,
        });

        const providerSnapshot = await f.get();
        expect(providerSnapshot.statusCode, providerSnapshot.body).toBe(200);
        expect(providerSnapshot.json()).toMatchObject({
          identityId: f.authorId,
          name: "Ursula K. Le Guin",
          sortName: "Le Guin, Ursula K.",
          fields: {
            name: { value: "Provider Author Name", sourceProvider: "openlibrary", locked: false },
            sortName: {
              value: "Provider Author Sort",
              sourceProvider: "openlibrary",
              locked: false,
            },
          },
        });
        expect(providerSnapshot.json().revision).toMatch(/^[a-f0-9]{64}$/);
        expect((await f.snapshot()).authors).toEqual(authorsBefore);

        const savedBoth = await f.put(providerSnapshot.json().revision, {
          name: "Ursula K. Le Guin (manual)",
          sortName: "Le Guin, Ursula K. (manual)",
        });
        expect(savedBoth.statusCode, savedBoth.body).toBe(200);
        expect(savedBoth.json()).toMatchObject({
          identityId: f.authorId,
          name: "Ursula K. Le Guin (manual)",
          sortName: "Le Guin, Ursula K. (manual)",
          fields: {
            name: {
              value: "Ursula K. Le Guin (manual)",
              sourceProvider: "manual",
              locked: true,
            },
            sortName: {
              value: "Le Guin, Ursula K. (manual)",
              sourceProvider: "manual",
              locked: true,
            },
          },
        });
        expect((await f.snapshot()).authors).toEqual(
          authorsBefore.map((author) =>
            author.identity_id === f.authorId
              ? {
                  ...author,
                  name: "Ursula K. Le Guin (manual)",
                  sort_name: "Le Guin, Ursula K. (manual)",
                }
              : author
          )
        );

        const lockedRevision = savedBoth.json().revision as string;
        expect(
          await f.metadata.setField(f.authorId, "name", "Provider name candidate", {
            provider: "openlibrary",
            sourceId: "OL-AUTHOR-2",
          })
        ).toEqual({ applied: false });
        expect(
          await f.metadata.setField(f.authorId, "sortName", "Provider sort candidate", {
            provider: "openlibrary",
            sourceId: "OL-AUTHOR-2",
          })
        ).toEqual({ applied: false });
        expect(await f.metadata.getCandidates(f.authorId, "name")).toContainEqual(
          expect.objectContaining({
            value: "Provider name candidate",
            sourceProvider: "openlibrary",
          })
        );
        expect(await f.metadata.getCandidates(f.authorId, "sortName")).toContainEqual(
          expect.objectContaining({
            value: "Provider sort candidate",
            sourceProvider: "openlibrary",
          })
        );

        await f.db
          .updateTable("metadata_fields")
          .set({ stale: 1 })
          .where("identity_id", "=", f.authorId)
          .where("field", "=", "name")
          .execute();
        const staleProjection = await f.get();
        expect(staleProjection.statusCode).toBe(200);
        expect(staleProjection.json().revision).toBe(lockedRevision);
        expect(staleProjection.json().fields.name.stale).toBe(true);

        const nameOnly = await f.put(staleProjection.json().revision, {
          name: "Corrected Author Name",
        });
        expect(nameOnly.statusCode, nameOnly.body).toBe(200);
        expect(nameOnly.json()).toMatchObject({
          name: "Corrected Author Name",
          sortName: "Le Guin, Ursula K. (manual)",
          fields: {
            name: { value: "Corrected Author Name", sourceProvider: "manual", locked: true },
            sortName: {
              value: "Le Guin, Ursula K. (manual)",
              sourceProvider: "manual",
              locked: true,
            },
          },
        });
        const current = await f.get();
        expect(current.statusCode).toBe(200);
        expect(current.json().revision).toBe(nameOnly.json().revision);
        expect(await f.protectedSnapshot()).toEqual(graphBefore);
        expect(
          await f.db
            .selectFrom("authors")
            .selectAll()
            .where("identity_id", "=", f.authorId)
            .executeTakeFirstOrThrow()
        ).toMatchObject({
          name: "Corrected Author Name",
          sort_name: "Le Guin, Ursula K. (manual)",
        });
      } finally {
        await f.close();
      }
    });

    it("reuses an Author after sort-name-only editing and refuses conflicting name/sort holders", async () => {
      const f = await fixture();
      try {
        const initial = await f.get();
        expect(initial.statusCode, initial.body).toBe(200);
        const edited = await f.put(initial.json().revision, { sortName: "U. K. Le Guin" });
        expect(edited.statusCode, edited.body).toBe(200);
        expect(edited.json()).toMatchObject({
          identityId: f.authorId,
          name: "Ursula K. Le Guin",
          sortName: "U. K. Le Guin",
          fields: {
            sortName: {
              value: "U. K. Le Guin",
              sourceProvider: "manual",
              locked: true,
            },
          },
        });
        const beforeAdd = await f.snapshot();
        const added = await f.add({
          olid: "OL-SYNTHETIC-AUTHOR-SORT-EDIT-REUSE",
          title: "A New Work After Author Edit",
          author: "Ursula K. Le Guin",
          formats: [{ format: "epub", requirement: "required" }],
        });
        expect(added.statusCode, added.body).toBe(201);
        expect(added.json()).toMatchObject({ existed: false });
        const addedWorkId = added.json<{ workId: string }>().workId;
        const afterAdd = await f.snapshot();
        expect(afterAdd.authors).toEqual(beforeAdd.authors);
        expect(afterAdd.authors).toHaveLength(beforeAdd.authors.length);
        expect(afterAdd.works).toHaveLength(beforeAdd.works.length + 1);
        expect(afterAdd.works).toContainEqual(
          expect.objectContaining({
            identity_id: addedWorkId,
            author_identity_id: f.authorId,
            title: "A New Work After Author Edit",
          })
        );
        expect(await f.metadata.getField(f.authorId, "sortName")).toMatchObject({
          field: "sortName",
          value: "U. K. Le Guin",
          sourceProvider: "manual",
          locked: true,
        });
        const afterAddDetail = await f.get();
        expect(afterAddDetail.json().revision).toBe(edited.json().revision);
        expect(afterAddDetail.json()).toMatchObject({
          name: "Ursula K. Le Guin",
          sortName: "U. K. Le Guin",
          fields: {
            sortName: {
              value: "U. K. Le Guin",
              sourceProvider: "manual",
              locked: true,
            },
          },
        });

        await f.books.createAuthor({
          name: "Different Legacy Author",
          sortName: "URSULA K. LE GUIN",
        });
        const beforeAmbiguousAdd = await f.snapshot();
        const ambiguous = await f.add({
          olid: "OL-SYNTHETIC-AUTHOR-SORT-EDIT-AMBIGUOUS",
          title: "Ambiguous Author Work",
          author: "Ursula K. Le Guin",
          formats: [{ format: "epub", requirement: "required" }],
        });
        expect(ambiguous.statusCode, ambiguous.body).toBe(409);
        expect(await f.snapshot()).toEqual(beforeAmbiguousAdd);
      } finally {
        await f.close();
      }
    });

    it("reuses a name-edited Author when Audiobook Add receives its legacy sort name", async () => {
      const f = await fixture();
      try {
        const providerAuthorName = "Mara Wilson";
        const naturalSortName = providerAuthorName.toLowerCase();
        const editedAuthorName = "Mara W. Wilson";
        const authorId = await f.books.createAuthor({
          name: providerAuthorName,
          sortName: naturalSortName,
        });
        const initial = await f.get(authorId);
        expect(initial.statusCode, initial.body).toBe(200);
        const edited = await f.put(initial.json().revision, { name: editedAuthorName }, authorId);
        expect(edited.statusCode, edited.body).toBe(200);
        expect(edited.json()).toMatchObject({
          identityId: authorId,
          name: editedAuthorName,
          sortName: naturalSortName,
          fields: {
            name: { value: editedAuthorName, sourceProvider: "manual", locked: true },
          },
        });

        const beforeAdd = await f.snapshot();
        const title = "A Unique Audiobook Work After Author Edit";
        const added = await f.app.inject({
          method: "POST",
          url: "/api/v1/audiobooks",
          headers: { cookie: f.cookie },
          payload: {
            author: providerAuthorName,
            title,
            narrators: ["Synthetic Narrator"],
            language: "en",
          },
        });
        expect(added.statusCode, added.body).toBe(201);
        expect(added.json().authorId).toBe(authorId);
        const addedIds = added.json<{ authorId: string; workId: string; editionId: string }>();
        const afterAdd = await f.snapshot();
        expect(afterAdd.authors).toHaveLength(beforeAdd.authors.length);
        expect(afterAdd.authors).toContainEqual(
          expect.objectContaining({
            identity_id: authorId,
            name: editedAuthorName,
            sort_name: naturalSortName,
          })
        );
        expect(afterAdd.works).toContainEqual(
          expect.objectContaining({
            identity_id: addedIds.workId,
            author_identity_id: authorId,
            title,
          })
        );
        expect(afterAdd.audioEditions).toContainEqual(
          expect.objectContaining({
            identity_id: addedIds.editionId,
            work_identity_id: addedIds.workId,
          })
        );
        expect(await f.metadata.getField(authorId, "name")).toMatchObject({
          value: editedAuthorName,
          sourceProvider: "manual",
          locked: true,
        });
      } finally {
        await f.close();
      }
    });

    it("refuses Audiobook Add when canonical name and legacy sort name have different holders", async () => {
      const f = await fixture();
      try {
        const providerAuthorName = "Shared Audiobook Provider Name";
        await f.books.createAuthor({
          name: "Renamed Audiobook Author",
          sortName: providerAuthorName.toLowerCase(),
        });
        await f.books.createAuthor({
          name: providerAuthorName,
          sortName: "A Different Sort Name",
        });
        const beforeAdd = await f.snapshot();
        const response = await f.app.inject({
          method: "POST",
          url: "/api/v1/audiobooks",
          headers: { cookie: f.cookie },
          payload: {
            author: providerAuthorName,
            title: "Ambiguous Audiobook Work Must Not Be Added",
            narrators: ["Synthetic Narrator"],
            language: "en",
          },
        });

        expect(response.statusCode, response.body).toBe(409);
        expect(await f.snapshot()).toEqual(beforeAdd);
      } finally {
        await f.close();
      }
    });

    it("refuses Audiobook Add when a matching Author row has a wrong-kind identity", async () => {
      const f = await fixture();
      try {
        const authorId = await f.books.createAuthor({ name: "Wrong-kind Audio Author" });
        await f.db
          .updateTable("media_identities")
          .set({ kind: "work" })
          .where("id", "=", authorId)
          .execute();
        const beforeAdd = await f.snapshot();
        const response = await f.app.inject({
          method: "POST",
          url: "/api/v1/audiobooks",
          headers: { cookie: f.cookie },
          payload: {
            author: "Wrong-kind Audio Author",
            title: "Wrong-kind Audiobook Work Must Not Be Added",
            narrators: ["Synthetic Narrator"],
            language: "en",
          },
        });

        expect(response.statusCode, response.body).toBe(409);
        expect(await f.snapshot()).toEqual(beforeAdd);
      } finally {
        await f.close();
      }
    });

    it("fences stale writes before accepting a no-op and permits a current no-op", async () => {
      const f = await fixture();
      try {
        const initial = await f.get();
        expect(initial.statusCode, initial.body).toBe(200);
        await f.db
          .updateTable("authors")
          .set({ name: "Changed by another editor" })
          .where("identity_id", "=", f.authorId)
          .execute();

        const staleNoop = await f.put(initial.json().revision, {
          name: "Changed by another editor",
        });
        expect(staleNoop.statusCode, staleNoop.body).toBe(409);

        const current = await f.get();
        expect(current.statusCode).toBe(200);
        const currentNoop = await f.put(current.json().revision, {
          name: "Changed by another editor",
        });
        expect(currentNoop.statusCode, currentNoop.body).toBe(200);
        expect(currentNoop.json()).toMatchObject({
          identityId: f.authorId,
          name: "Changed by another editor",
          sortName: "Le Guin, Ursula K.",
        });
      } finally {
        await f.close();
      }
    });

    it("admits one concurrent save for one reviewed Author revision", async () => {
      const f = await fixture();
      try {
        const initial = await f.get();
        expect(initial.statusCode, initial.body).toBe(200);
        const revision = initial.json().revision as string;
        const results = await Promise.all([
          f.put(revision, { name: "Concurrent Author A" }),
          f.put(revision, { name: "Concurrent Author B" }),
        ]);

        expect(results.map((result) => result.statusCode).sort()).toEqual([200, 409]);
        const saved = results.find((result) => result.statusCode === 200)!.json();
        const persisted = await f.db
          .selectFrom("authors")
          .selectAll()
          .where("identity_id", "=", f.authorId)
          .executeTakeFirstOrThrow();
        expect(persisted.name).toBe(saved.name);
        expect(["Concurrent Author A", "Concurrent Author B"]).toContain(persisted.name);
        expect(persisted.sort_name).toBe("Le Guin, Ursula K.");
      } finally {
        await f.close();
      }
    });

    it("rejects malformed, omitted, coerced and unknown fields without changing the snapshot", async () => {
      const f = await fixture();
      try {
        const initial = await f.get();
        expect(initial.statusCode, initial.body).toBe(200);
        const revision = initial.json().revision as string;
        const before = await f.snapshot();
        const invalidBodies = [
          { expectedRevision: revision, changes: {} },
          { expectedRevision: revision, changes: { name: null } },
          { expectedRevision: revision, changes: { name: "   " } },
          { expectedRevision: revision, changes: { sortName: "x".repeat(301) } },
          { expectedRevision: revision, changes: { name: "Bad\u0001Name" } },
          { expectedRevision: revision, changes: { name: "Bad\u0085Name" } },
          { expectedRevision: revision, changes: { sortName: "Bad\u0085Sort" } },
          { expectedRevision: revision, changes: { name: 42 } },
          { expectedRevision: revision, changes: { displayName: "Not a supported field" } },
          { expectedRevision: revision, changes: { name: "Valid", extra: true } },
          { changes: { name: "Missing revision" } },
          { expectedRevision: revision, changes: { name: "Valid" }, unexpected: true },
        ];

        for (const payload of invalidBodies) {
          const response = await f.app.inject({
            method: "PUT",
            url: `/api/v1/books/authors/${f.authorId}/metadata`,
            headers: { cookie: f.cookie },
            payload,
          });
          expect(response.statusCode, response.body).toBe(400);
        }
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("refuses missing and wrong-kind identities", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        const missingId = randomUUID();
        for (const id of [missingId, f.workId, f.audioEditionId]) {
          const get = await f.get(id);
          expect(get.statusCode, get.body).toBe(404);
          const put = await f.put("0".repeat(64), { name: "Must not write" }, id);
          expect(put.statusCode, put.body).toBe(404);
        }
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("requires administrator Normal mode and preserves the full graph under denied writes", async () => {
      const f = await fixture();
      try {
        const initial = await f.get();
        expect(initial.statusCode, initial.body).toBe(200);
        const before = await f.snapshot();
        await f.db
          .updateTable("users")
          .set({ role: "user" })
          .where("username", "=", "admin")
          .execute();
        const nonAdmin = await f.put(initial.json().revision, { name: "Forbidden" });
        expect(nonAdmin.statusCode, nonAdmin.body).toBe(403);

        await f.db
          .updateTable("users")
          .set({ role: "admin" })
          .where("username", "=", "admin")
          .execute();
        const observe = await f.app.inject({
          method: "PUT",
          url: "/api/v1/operations/observe",
          headers: { cookie: f.cookie },
          payload: { enabled: true },
        });
        expect(observe.statusCode, observe.body).toBe(200);
        const denied = await f.put(initial.json().revision, { name: "Observe denied" });
        expect(denied.statusCode, denied.body).toBe(503);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it.each(["author row", "metadata field"] as const)(
      "rolls back the whole edit when the %s write is rejected",
      async (failureStage) => {
        const f = await fixture();
        try {
          const initial = await f.get();
          expect(initial.statusCode, initial.body).toBe(200);
          const before = await f.snapshot();
          if (dialect.name === "sqlite") {
            await sql
              .raw(
                failureStage === "author row"
                  ? "CREATE TRIGGER author_edit_failure BEFORE UPDATE OF name, sort_name ON authors WHEN NEW.name <> OLD.name OR NEW.sort_name <> OLD.sort_name BEGIN SELECT RAISE(ABORT, 'fixture Author write rejection'); END"
                  : "CREATE TRIGGER author_edit_failure BEFORE INSERT ON metadata_fields WHEN NEW.field = 'name' BEGIN SELECT RAISE(ABORT, 'fixture metadata field rejection'); END"
              )
              .execute(f.db);
          } else {
            await sql
              .raw(
                failureStage === "author row"
                  ? "CREATE FUNCTION author_edit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.name IS DISTINCT FROM OLD.name OR NEW.sort_name IS DISTINCT FROM OLD.sort_name THEN RAISE EXCEPTION 'fixture Author write rejection'; END IF; RETURN NEW; END $$"
                  : "CREATE FUNCTION author_edit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.field = 'name' THEN RAISE EXCEPTION 'fixture metadata field rejection'; END IF; RETURN NEW; END $$"
              )
              .execute(f.db);
            await sql
              .raw(
                failureStage === "author row"
                  ? "CREATE TRIGGER author_edit_failure BEFORE UPDATE OF name, sort_name ON authors FOR EACH ROW EXECUTE FUNCTION author_edit_failure()"
                  : "CREATE TRIGGER author_edit_failure BEFORE INSERT ON metadata_fields FOR EACH ROW EXECUTE FUNCTION author_edit_failure()"
              )
              .execute(f.db);
          }

          const response = await f.put(initial.json().revision, {
            name: "Transaction must roll back",
            sortName: "Transaction, Rollback",
          });
          expect(response.statusCode, response.body).toBe(500);
          expect(await f.snapshot()).toEqual(before);
        } finally {
          await f.close();
        }
      }
    );
  });
}
