import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { sql } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { BookRepository, MetadataRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

for (const dialect of await testDialects()) {
  describe(`Audiobook Add atomicity [${dialect.name}]`, () => {
    it("rolls back the whole identity chain when provider alias persistence fails and retries cleanly", async () => {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-audiobook-add-atomicity-"));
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
      const suffix = randomUUID().replaceAll("-", "");
      const functionName = `audio_add_fail_alias_${suffix}`;
      const triggerName = `audio_add_fail_alias_trigger_${suffix}`;
      let triggerInstalled = false;
      let functionCreated = false;

      try {
        await app.ready();
        await runtime.mode.setObserve(false);
        const setup = await app.inject({
          method: "POST",
          url: "/api/v1/auth/setup",
          payload: { username: "admin", password: "correct-horse-battery" },
        });
        const cookie =
          "mediarr_session=" + setup.cookies.find((item) => item.name === "mediarr_session")!.value;
        const identifier = `OLATOMICITY${suffix}`;
        const isbn = "9780306406157";
        const payload = {
          author: `Atomicity Synthetic Author ${suffix}`,
          title: `Atomicity Synthetic Audiobook ${suffix}`,
          narrators: [`Atomicity Synthetic Narrator ${suffix}`],
          language: "en",
          abridged: false,
          isbn,
          identifiers: [{ type: "openlibrary-work", value: identifier, provider: "openlibrary" }],
        };
        const add = () =>
          app.inject({
            method: "POST",
            url: "/api/v1/audiobooks",
            headers: { cookie },
            payload,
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
          conflicts: await db.selectFrom("identity_conflicts").selectAll().orderBy("id").execute(),
          authors: await db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
          works: await db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
          bookEditions: await db.selectFrom("book_editions").selectAll().orderBy("id").execute(),
          audioEditions: await db
            .selectFrom("audiobook_editions")
            .selectAll()
            .orderBy("identity_id")
            .execute(),
          narrators: await db
            .selectFrom("audiobook_narrators")
            .selectAll()
            .orderBy("edition_identity_id")
            .orderBy("position")
            .execute(),
          representations: await db
            .selectFrom("audiobook_representations")
            .selectAll()
            .orderBy("id")
            .execute(),
          parts: await db.selectFrom("audiobook_parts").selectAll().orderBy("id").execute(),
          chapters: await db
            .selectFrom("audiobook_chapters")
            .selectAll()
            .orderBy("edition_identity_id")
            .orderBy("idx")
            .execute(),
          metadata: await db
            .selectFrom("metadata_fields")
            .selectAll()
            .orderBy("identity_id")
            .orderBy("field")
            .execute(),
          metadataCandidates: await db
            .selectFrom("metadata_field_candidates")
            .selectAll()
            .orderBy("identity_id")
            .orderBy("field")
            .orderBy("source_provider")
            .execute(),
          targets: await db.selectFrom("book_format_targets").selectAll().orderBy("id").execute(),
          assets: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
          physicalFiles: await db.selectFrom("physical_files").selectAll().orderBy("id").execute(),
          ownershipClaims: await db
            .selectFrom("ownership_claims")
            .selectAll()
            .orderBy("id")
            .execute(),
          jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
        });

        const before = await snapshot();
        if (dialect.name === "sqlite") {
          await sql
            .raw(
              `CREATE TRIGGER ${triggerName} BEFORE INSERT ON external_aliases WHEN NEW.namespace = 'openlibrary.work' BEGIN SELECT RAISE(ABORT, 'synthetic provider alias failure'); END`
            )
            .execute(db);
          triggerInstalled = true;
        } else {
          await sql
            .raw(
              `CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic provider alias failure'; END $$`
            )
            .execute(db);
          functionCreated = true;
          await sql
            .raw(
              `CREATE TRIGGER ${triggerName} BEFORE INSERT ON external_aliases FOR EACH ROW WHEN (NEW.namespace = 'openlibrary.work') EXECUTE FUNCTION ${functionName}()`
            )
            .execute(db);
          triggerInstalled = true;
        }

        const failed = await add();
        const afterFailure = await snapshot();

        if (dialect.name === "sqlite") {
          await sql.raw(`DROP TRIGGER IF EXISTS ${triggerName}`).execute(db);
          triggerInstalled = false;
        } else {
          await sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON external_aliases`).execute(db);
          triggerInstalled = false;
          await sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`).execute(db);
          functionCreated = false;
        }

        const retried = await add();
        const afterRetry = await snapshot();

        expect(failed.statusCode, failed.body).toBe(500);
        expect(afterFailure).toEqual(before);
        expect(retried.statusCode, retried.body).toBe(201);
        const created = retried.json<{
          authorId: string;
          workId: string;
          editionId: string;
          duplicate: boolean;
        }>();
        expect(created.duplicate).toBe(false);
        expect(afterRetry.identities).toHaveLength(before.identities.length + 3);
        expect(afterRetry.authors).toHaveLength(before.authors.length + 1);
        expect(afterRetry.works).toHaveLength(before.works.length + 1);
        expect(afterRetry.audioEditions).toHaveLength(before.audioEditions.length + 1);
        expect(afterRetry.narrators).toHaveLength(before.narrators.length + 1);
        expect(afterRetry.aliases).toHaveLength(before.aliases.length + 2);
        expect(afterRetry.identities).toContainEqual(
          expect.objectContaining({ id: created.authorId, kind: "author" })
        );
        expect(afterRetry.identities).toContainEqual(
          expect.objectContaining({ id: created.workId, kind: "work" })
        );
        expect(afterRetry.identities).toContainEqual(
          expect.objectContaining({ id: created.editionId, kind: "audiobook-edition" })
        );
        expect(afterRetry.authors).toContainEqual(
          expect.objectContaining({ identity_id: created.authorId, name: payload.author })
        );
        expect(afterRetry.works).toContainEqual(
          expect.objectContaining({
            identity_id: created.workId,
            author_identity_id: created.authorId,
            title: payload.title,
          })
        );
        expect(afterRetry.audioEditions).toContainEqual(
          expect.objectContaining({
            identity_id: created.editionId,
            work_identity_id: created.workId,
          })
        );
        expect(afterRetry.narrators).toContainEqual(
          expect.objectContaining({
            edition_identity_id: created.editionId,
            name: payload.narrators[0],
          })
        );
        expect(afterRetry.aliases).toContainEqual(
          expect.objectContaining({
            identity_id: created.editionId,
            provider: "manual",
            namespace: "isbn",
            value: isbn,
          })
        );
        expect(afterRetry.aliases).toContainEqual(
          expect.objectContaining({
            identity_id: created.editionId,
            provider: "openlibrary",
            namespace: "openlibrary.work",
            value: identifier,
          })
        );
      } finally {
        if (triggerInstalled) {
          if (dialect.name === "sqlite") {
            await sql.raw(`DROP TRIGGER IF EXISTS ${triggerName}`).execute(db);
          } else {
            await sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON external_aliases`).execute(db);
          }
        }
        if (functionCreated) await sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`).execute(db);
        await runtime.stop();
        await app.close();
        await ctx.cleanup();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("preserves an existing paused Author and Work when Edition alias persistence fails", async () => {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-audiobook-add-existing-atomicity-"));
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
      const suffix = randomUUID().replaceAll("-", "");
      const functionName = `audio_add_existing_fail_alias_${suffix}`;
      const triggerName = `audio_add_existing_fail_alias_trigger_${suffix}`;
      let triggerInstalled = false;
      let functionCreated = false;

      try {
        await app.ready();
        await runtime.mode.setObserve(false);
        const setup = await app.inject({
          method: "POST",
          url: "/api/v1/auth/setup",
          payload: { username: "admin", password: "correct-horse-battery" },
        });
        const cookie =
          "mediarr_session=" + setup.cookies.find((item) => item.name === "mediarr_session")!.value;
        const suffixLabel = suffix.slice(0, 12);
        const providerAuthorName = `Provider Author ${suffixLabel}`;
        const canonicalAuthorName = `Manually Renamed Author ${suffixLabel}`;
        const title = `Existing Work For Audio Add ${suffixLabel}`;
        const identifier = `OLEXISTING${suffix}`;
        const isbn = "9780765326355";
        const books = new BookRepository(db);
        const authorId = await books.createAuthor({
          name: canonicalAuthorName,
          sortName: providerAuthorName.toLowerCase(),
          monitored: false,
        });
        const workId = await books.addWork(authorId, { title });
        await db
          .updateTable("works")
          .set({ monitored: 0 })
          .where("identity_id", "=", workId)
          .execute();
        await new MetadataRepository(db).setField(authorId, "name", canonicalAuthorName, {
          provider: "manual",
        });

        const payload = {
          author: providerAuthorName,
          title,
          narrators: [`Existing-Work Synthetic Narrator ${suffixLabel}`],
          language: "en",
          abridged: false,
          isbn,
          identifiers: [{ type: "openlibrary-work", value: identifier, provider: "openlibrary" }],
        };
        const add = () =>
          app.inject({
            method: "POST",
            url: "/api/v1/audiobooks",
            headers: { cookie },
            payload,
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
          conflicts: await db.selectFrom("identity_conflicts").selectAll().orderBy("id").execute(),
          authors: await db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
          works: await db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
          bookEditions: await db.selectFrom("book_editions").selectAll().orderBy("id").execute(),
          audioEditions: await db
            .selectFrom("audiobook_editions")
            .selectAll()
            .orderBy("identity_id")
            .execute(),
          narrators: await db
            .selectFrom("audiobook_narrators")
            .selectAll()
            .orderBy("edition_identity_id")
            .orderBy("position")
            .execute(),
          representations: await db
            .selectFrom("audiobook_representations")
            .selectAll()
            .orderBy("id")
            .execute(),
          parts: await db.selectFrom("audiobook_parts").selectAll().orderBy("id").execute(),
          chapters: await db
            .selectFrom("audiobook_chapters")
            .selectAll()
            .orderBy("edition_identity_id")
            .orderBy("idx")
            .execute(),
          metadata: await db
            .selectFrom("metadata_fields")
            .selectAll()
            .orderBy("identity_id")
            .orderBy("field")
            .execute(),
          metadataCandidates: await db
            .selectFrom("metadata_field_candidates")
            .selectAll()
            .orderBy("identity_id")
            .orderBy("field")
            .orderBy("source_provider")
            .execute(),
          targets: await db.selectFrom("book_format_targets").selectAll().orderBy("id").execute(),
          assets: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
          physicalFiles: await db.selectFrom("physical_files").selectAll().orderBy("id").execute(),
          ownershipClaims: await db
            .selectFrom("ownership_claims")
            .selectAll()
            .orderBy("id")
            .execute(),
          jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
        });

        const before = await snapshot();
        if (dialect.name === "sqlite") {
          await sql
            .raw(
              `CREATE TRIGGER ${triggerName} BEFORE INSERT ON external_aliases WHEN NEW.namespace = 'openlibrary.work' BEGIN SELECT RAISE(ABORT, 'synthetic provider alias failure'); END`
            )
            .execute(db);
          triggerInstalled = true;
        } else {
          await sql
            .raw(
              `CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic provider alias failure'; END $$`
            )
            .execute(db);
          functionCreated = true;
          await sql
            .raw(
              `CREATE TRIGGER ${triggerName} BEFORE INSERT ON external_aliases FOR EACH ROW WHEN (NEW.namespace = 'openlibrary.work') EXECUTE FUNCTION ${functionName}()`
            )
            .execute(db);
          triggerInstalled = true;
        }

        const failed = await add();
        const afterFailure = await snapshot();
        if (dialect.name === "sqlite") {
          await sql.raw(`DROP TRIGGER IF EXISTS ${triggerName}`).execute(db);
          triggerInstalled = false;
        } else {
          await sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON external_aliases`).execute(db);
          triggerInstalled = false;
          await sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`).execute(db);
          functionCreated = false;
        }

        const retried = await add();
        const afterRetry = await snapshot();
        const created = retried.json<{
          authorId: string;
          workId: string;
          editionId: string;
          duplicate: boolean;
        }>();

        expect(failed.statusCode, failed.body).toBe(500);
        expect(afterFailure).toEqual(before);
        expect(retried.statusCode, retried.body).toBe(201);
        expect(created.duplicate).toBe(false);
        expect(created.authorId).toBe(authorId);
        expect(created.workId).toBe(workId);
        expect(afterRetry.authors).toEqual(before.authors);
        expect(afterRetry.works).toEqual(before.works);
        expect(afterRetry.metadata).toEqual(before.metadata);
        expect(afterRetry.audioEditions).toHaveLength(before.audioEditions.length + 1);
        expect(afterRetry.narrators).toHaveLength(before.narrators.length + 1);
        expect(afterRetry.aliases).toHaveLength(before.aliases.length + 2);
        expect(afterRetry.aliases).toContainEqual(
          expect.objectContaining({
            identity_id: created.editionId,
            provider: "manual",
            namespace: "isbn",
            value: isbn,
          })
        );
        expect(afterRetry.aliases).toContainEqual(
          expect.objectContaining({
            identity_id: created.editionId,
            provider: "openlibrary",
            namespace: "openlibrary.work",
            value: identifier,
          })
        );
      } finally {
        if (triggerInstalled) {
          if (dialect.name === "sqlite") {
            await sql.raw(`DROP TRIGGER IF EXISTS ${triggerName}`).execute(db);
          } else {
            await sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON external_aliases`).execute(db);
          }
        }
        if (functionCreated) await sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`).execute(db);
        await runtime.stop();
        await app.close();
        await ctx.cleanup();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
}
