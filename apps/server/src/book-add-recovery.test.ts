import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, sql } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { BookRepository, IdentityRepository } from "@mediarr/domain";
import type { OpenLibraryProvider } from "@mediarr/metadata";
import { HttpRequestError } from "@mediarr/networking";
import { buildApp } from "./app.js";
import { resolveProviderBook } from "./services/bookAdd.js";
import { createRuntime } from "./services/runtime.js";

for (const dialect of await testDialects()) {
  describe(`Book add transaction recovery [${dialect.name}]`, () => {
    async function fixture() {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-book-add-recovery-"));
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
        webDistDir: path.join(dir, "none"),
      });
      await app.ready();
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" },
      });
      const cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
      const books = new BookRepository(db);
      const identities = new IdentityRepository(db);
      const snapshot = async () => ({
        identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
        authors: await db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
        works: await db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
        aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
        conflicts: await db.selectFrom("identity_conflicts").selectAll().orderBy("id").execute(),
        titles: await db.selectFrom("title_aliases").selectAll().orderBy("id").execute(),
        metadata: await db
          .selectFrom("metadata_fields")
          .selectAll()
          .orderBy("identity_id")
          .orderBy("field")
          .execute(),
        candidates: await db
          .selectFrom("metadata_field_candidates")
          .selectAll()
          .orderBy("id")
          .execute(),
        targets: await db.selectFrom("book_format_targets").selectAll().orderBy("id").execute(),
        jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
      });
      const add = (payload: unknown) =>
        app.inject({
          method: "POST",
          url: "/api/v1/books",
          headers: { cookie },
          payload: payload as object,
        });
      const seedWorkAlias = async (name: string, title: string, olid: string) => {
        const author = await books.createAuthor({ name });
        const work = await books.addWork(author, { title });
        const alias = await identities.setExternalAlias(work, {
          provider: "openlibrary",
          namespace: "work",
          value: olid,
          confidence: 1,
        });
        return { author, work, alias };
      };
      return {
        db,
        app,
        runtime,
        books,
        identities,
        cookie,
        snapshot,
        add,
        seedWorkAlias,
        async close() {
          await runtime.stop();
          await app.close();
          await ctx.cleanup();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    }

    it("reuses catalogue hits during an outage but resolves current Work ownership again", async () => {
      const f = await fixture();
      try {
        const hit = {
          olid: "OL912345W", title: "Synthetic catalogue", authors: ["Fixture author"],
          firstPublishYear: 2005, coverUrl: null, isbns: [], subjects: [], languages: [], editionCount: 1,
        };
        let calls = 0;
        f.runtime.openLibrary = {
          searchWorks: async () => {
            if (++calls > 1) throw new HttpRequestError("unavailable", "https://example.invalid", 503);
            return [hit];
          },
        } as unknown as OpenLibraryProvider;
        const search = () => f.app.inject({
          method: "GET",
          url: "/api/v1/books/search?q=synthetic",
          headers: { cookie: f.cookie },
        });
        const live = await search();
        expect(live.json().results).toEqual([{ ...hit, identityState: "new", workId: null }]);
        const { work: workId } = await f.seedWorkAlias("Fixture author", hit.title, hit.olid);
        const before = await f.snapshot();
        const fallback = await search();
        expect(calls).toBe(2);
        expect(fallback.statusCode).toBe(200);
        expect(fallback.headers["x-mediarr-book-catalogue"]).toBe("cached");
        expect(fallback.json()).toEqual({
          configured: true, provider: "openlibrary",
          results: [{ ...hit, identityState: "existing", workId }],
        });
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("rolls back failed format creation completely and allows the same Add to be retried", async () => {
      const f = await fixture();
      try {
        if (dialect.name === "sqlite") {
          await sql
            .raw(
              `CREATE TRIGGER synthetic_book_target_failure BEFORE INSERT ON book_format_targets BEGIN SELECT RAISE(ABORT, 'synthetic target insert failure'); END`
            )
            .execute(f.db);
        } else {
          await sql
            .raw(
              `CREATE FUNCTION synthetic_book_target_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic target insert failure'; END $$`
            )
            .execute(f.db);
          await sql
            .raw(
              `CREATE TRIGGER synthetic_book_target_failure BEFORE INSERT ON book_format_targets FOR EACH ROW EXECUTE FUNCTION synthetic_book_target_failure()`
            )
            .execute(f.db);
        }
        const before = await f.snapshot();
        const payload = {
          olid: "OL-SYNTHETIC-ATOMIC-ADD",
          title: "Synthetic atomic add",
          author: "Synthetic recovery author",
          formats: [
            { format: "epub", requirement: "required" },
            { format: "pdf", requirement: "optional" },
          ],
        };
        const failed = await f.add(payload);
        expect(failed.statusCode, failed.body).toBe(500);
        expect(await f.snapshot()).toEqual(before);

        if (dialect.name === "sqlite") {
          await sql.raw("DROP TRIGGER synthetic_book_target_failure").execute(f.db);
        } else {
          await sql
            .raw("DROP TRIGGER synthetic_book_target_failure ON book_format_targets")
            .execute(f.db);
          await sql.raw("DROP FUNCTION synthetic_book_target_failure()").execute(f.db);
        }
        const retried = await f.add(payload);
        expect(retried.statusCode, retried.body).toBe(201);
        expect(retried.json()).toMatchObject({ existed: false });
        const workId = retried.json<{ workId: string }>().workId;
        const after = await f.snapshot();
        expect(after.identities).toHaveLength(2);
        expect(after.authors).toHaveLength(1);
        expect(after.works).toEqual([
          expect.objectContaining({
            identity_id: workId,
            author_identity_id: after.authors[0]!.identity_id,
          }),
        ]);
        expect(after.aliases).toEqual([
          expect.objectContaining({
            identity_id: workId,
            provider: "openlibrary",
            namespace: "work",
            value: payload.olid,
          }),
        ]);
        expect(after.conflicts).toEqual([]);
        expect(after.targets).toHaveLength(2);
        expect(
          after.targets
            .map((target) => [target.format, target.requirement, target.monitored])
            .sort()
        ).toEqual([
          ["epub", "required", 1],
          ["pdf", "optional", 1],
        ]);
        expect(after.jobs).toEqual([]);
      } finally {
        await f.close();
      }
    });

    it("serializes concurrent requests for one Open Library Work to one Author and Work", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        const payload = {
          olid: "OL-SYNTHETIC-CONCURRENT-ADD",
          title: "Concurrent atomic add",
          author: "Concurrent recovery author",
          formats: [{ format: "epub", requirement: "required" }],
        };
        const results = await Promise.all([f.add(payload), f.add(payload)]);
        expect(results.map((result) => result.statusCode).sort((a, b) => a - b)).toEqual([
          200, 201,
        ]);
        const workIds = results.map((result) => result.json<{ workId: string }>().workId);
        expect(new Set(workIds).size).toBe(1);
        expect(results.map((result) => result.json<{ existed: boolean }>().existed).sort()).toEqual(
          [false, true]
        );
        const after = await f.snapshot();
        expect(after.identities).toHaveLength(2);
        expect(after.authors).toHaveLength(1);
        expect(after.works).toHaveLength(1);
        expect(after.works[0]!.identity_id).toBe(workIds[0]);
        expect(after.aliases).toHaveLength(1);
        expect(after.conflicts).toEqual([]);
        expect(after.targets).toHaveLength(1);
        expect(after.jobs).toEqual(before.jobs);
      } finally {
        await f.close();
      }
    });

    it("refuses conflicted Open Library aliases and projects them as conflict with no Work id", async () => {
      const f = await fixture();
      try {
        const olid = "OL-SYNTHETIC-AMBIGUOUS-ADD";
        const first = await f.seedWorkAlias("First alias author", "First alias work", olid);
        const second = await f.seedWorkAlias("Second alias author", "Second alias work", olid);
        expect(first.alias.conflictId).toBeNull();
        expect(second.alias.conflictId).not.toBeNull();
        expect(await resolveProviderBook(f.db, olid)).toEqual({
          identityState: "conflict",
          workId: null,
        });
        const before = await f.snapshot();
        const refused = await f.add({
          olid,
          title: "Do not guess this identity",
          author: "New ambiguous author",
          formats: [{ format: "epub", requirement: "required" }],
        });
        expect(refused.statusCode, refused.body).toBe(409);
        expect(await f.snapshot()).toEqual(before);

        const searchHit = {
          olid,
          title: "Ambiguous provider result",
          authors: ["First alias author"],
          firstPublishYear: null,
          coverUrl: null,
          isbns: [],
          subjects: [],
          languages: [],
          editionCount: 1,
        };
        f.runtime.openLibrary = {
          searchWorks: async () => [searchHit],
        } as unknown as OpenLibraryProvider;
        const search = await f.app.inject({
          method: "GET",
          url: "/api/v1/books/search?q=ambiguous",
          headers: { cookie: f.cookie },
        });
        expect(search.statusCode, search.body).toBe(200);
        expect(search.json().results).toEqual([
          expect.objectContaining({
            olid,
            identityState: "conflict",
            workId: null,
          }),
        ]);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("refuses a wrong-kind Open Library holder for both Add and search", async () => {
      const f = await fixture();
      try {
        const olid = "OL-SYNTHETIC-WRONG-KIND";
        const author = await f.books.createAuthor({ name: "Wrong-kind alias holder" });
        await f.identities.setExternalAlias(author, {
          provider: "openlibrary",
          namespace: "work",
          value: olid,
          confidence: 1,
        });
        expect(await resolveProviderBook(f.db, olid)).toEqual({
          identityState: "conflict",
          workId: null,
        });
        const before = await f.snapshot();
        const refused = await f.add({
          olid,
          title: "Wrong-kind holder must not become a Work",
          author: "New author",
          formats: [{ format: "epub", requirement: "required" }],
        });
        expect(refused.statusCode, refused.body).toBe(409);
        expect(await f.snapshot()).toEqual(before);

        f.runtime.openLibrary = {
          searchWorks: async () => [
            {
              olid,
              title: "Wrong-kind provider result",
              authors: ["Wrong-kind alias holder"],
              firstPublishYear: null,
              coverUrl: null,
              isbns: [],
              subjects: [],
              languages: [],
              editionCount: 1,
            },
          ],
        } as unknown as OpenLibraryProvider;
        const search = await f.app.inject({
          method: "GET",
          url: "/api/v1/books/search?q=wrong-kind",
          headers: { cookie: f.cookie },
        });
        expect(search.statusCode, search.body).toBe(200);
        expect(search.json().results[0]).toMatchObject({
          olid,
          identityState: "conflict",
          workId: null,
        });
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("preserves operator metadata, monitoring and format rows when replaying an existing Work", async () => {
      const f = await fixture();
      try {
        const created = await f.add({
          olid: "OL-SYNTHETIC-VALID-REPLAY",
          title: "Provider title at creation",
          author: "Replay author",
          firstPublishedYear: 1950,
          formats: [{ format: "epub", requirement: "required" }],
        });
        expect(created.statusCode, created.body).toBe(201);
        const workId = created.json<{ workId: string }>().workId;
        const work = await f.db
          .selectFrom("works")
          .select("author_identity_id")
          .where("identity_id", "=", workId)
          .executeTakeFirstOrThrow();
        const now = nowIso();
        await f.db
          .updateTable("authors")
          .set({ name: "Operator selected author name", monitored: 0 })
          .where("identity_id", "=", work.author_identity_id)
          .execute();
        await f.db
          .updateTable("works")
          .set({ title: "Operator selected title", first_published_year: 1981, monitored: 0 })
          .where("identity_id", "=", workId)
          .execute();
        await f.db
          .insertInto("metadata_fields")
          .values({
            identity_id: workId,
            field: "description",
            value: JSON.stringify("operator-authored description"),
            source_provider: "manual",
            source_id: null,
            fetched_at: now,
            confidence: 1,
            locked: 1,
            locked_at: now,
            stale: 0,
          })
          .execute();
        await f.db
          .updateTable("book_format_targets")
          .set({ requirement: "optional", monitored: 0 })
          .where("work_identity_id", "=", workId)
          .where("format", "=", "epub")
          .execute();
        const before = await f.snapshot();
        const replay = await f.add({
          olid: "OL-SYNTHETIC-VALID-REPLAY",
          title: "A changed provider title must not overwrite the operator",
          author: "A differently named author",
          firstPublishedYear: 2024,
          formats: [{ format: "mobi", requirement: "required" }],
        });
        expect(replay.statusCode, replay.body).toBe(200);
        expect(replay.json()).toEqual({ workId, existed: true });
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("refuses ambiguous stored Authors after case and whitespace normalization", async () => {
      const f = await fixture();
      try {
        const firstAuthor = await f.books.createAuthor({
          name: "First normalized collision",
          sortName: "Ambiguous Stored Author",
        });
        const secondAuthor = await f.books.createAuthor({
          name: "Second normalized collision",
          sortName: "  ambiguous stored author  ",
        });
        expect(firstAuthor).not.toBe(secondAuthor);
        const before = await f.snapshot();
        const result = await f.add({
          olid: "OL-SYNTHETIC-AUTHOR-COLLISION",
          title: "Do not select one of two Authors",
          author: "  AMBIGUOUS STORED AUTHOR  ",
          formats: [{ format: "epub", requirement: "required" }],
        });
        expect(result.statusCode, result.body).toBe(409);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("keeps Add administrator-only and Observe-denied while provider search stays read-only", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        const payload = {
          olid: "OL-SYNTHETIC-OBSERVE-ADD",
          title: "Observe must refuse this Add",
          author: "Observe test author",
          formats: [{ format: "epub", requirement: "required" }],
        };
        await f.db
          .updateTable("users")
          .set({ role: "user" })
          .where("username", "=", "admin")
          .execute();
        const nonAdmin = await f.add(payload);
        expect(nonAdmin.statusCode, nonAdmin.body).toBe(403);
        expect(await f.snapshot()).toEqual(before);

        await f.db
          .updateTable("users")
          .set({ role: "admin" })
          .where("username", "=", "admin")
          .execute();
        await f.db
          .insertInto("app_settings")
          .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
          .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" }))
          .execute();
        const observe = await f.add(payload);
        expect(observe.statusCode, observe.body).toBe(503);
        expect(await f.snapshot()).toEqual(before);

        const searchHit = {
          olid: "OL-SYNTHETIC-OBSERVE-SEARCH",
          title: "Read-only provider result",
          authors: ["Observe test author"],
          firstPublishYear: 2001,
          coverUrl: null,
          isbns: [],
          subjects: [],
          languages: [],
          editionCount: 1,
        };
        f.runtime.openLibrary = {
          searchWorks: async () => [searchHit],
        } as unknown as OpenLibraryProvider;
        const search = await f.app.inject({
          method: "GET",
          url: "/api/v1/books/search?q=observe",
          headers: { cookie: f.cookie },
        });
        expect(search.statusCode, search.body).toBe(200);
        expect(search.json().results).toEqual([
          expect.objectContaining({
            olid: searchHit.olid,
            identityState: "new",
            workId: null,
          }),
        ]);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });
  });
}
