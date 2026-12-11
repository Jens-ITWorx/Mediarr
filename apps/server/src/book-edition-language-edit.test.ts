import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, sql, type Db } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { AudiobookRepository } from "@mediarr/audiobooks";
import {
  BookRepository,
  FileAssetRepository,
  IdentityRepository,
  saveBookEditionLanguageMetadata,
} from "@mediarr/domain";
import { OwnershipGraph, statIdentity } from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

for (const dialect of await testDialects()) {
  describe(`Book Edition language Edit [${dialect.name}]`, () => {
    async function fixture() {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-book-edition-language-edit-"));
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

      try {
        await app.ready();
        const setup = await app.inject({
          method: "POST",
          url: "/api/v1/auth/setup",
          payload: { username: "admin", password: "correct-horse-battery" },
        });
        const cookie =
          "mediarr_session=" + setup.cookies.find((item) => item.name === "mediarr_session")!.value;
        const books = new BookRepository(db);
        const identities = new IdentityRepository(db);
        const authorId = await books.createAuthor({ name: "Synthetic language metadata author" });
        const otherAuthorId = await books.createAuthor({ name: "Other language metadata author" });
        const workId = await books.addWork(authorId, {
          title: "Synthetic language metadata Work",
        });
        const otherWorkId = await books.addWork(otherAuthorId, {
          title: "Other language metadata Work",
        });
        const editionId = await books.addEdition(workId, {
          kind: "ebook",
          isbn: "9780306406157",
          language: "nl",
        });
        const siblingEditionId = await books.addEdition(workId, {
          kind: "ebook",
          isbn: "9780765326355",
          language: "de",
          editionName: "Synthetic sibling name",
        });
        const foreignEditionId = await books.addEdition(otherWorkId, {
          kind: "ebook",
          isbn: "9780441013593",
          language: "fr",
        });
        const nonEbookEditionId = await books.addEdition(workId, {
          kind: "audiobook",
          narrator: "Synthetic language narrator",
          language: "en",
        });
        const printEditionId = await books.addEdition(workId, {
          kind: "print-ref",
          isbn: "9780552131070",
          language: "en",
        });

        await runtime.bookMonitoring.setTargets(workId, [
          { format: "pdf", editionId },
          { format: "epub", requirement: "optional", editionId },
        ]);
        await runtime.bookMonitoring.setTargets(otherWorkId, [
          { format: "pdf", editionId: foreignEditionId },
        ]);
        const audioEditionId = await new AudiobookRepository(db).createEdition({
          workIdentityId: workId,
          narrators: ["Synthetic separate audiobook"],
        });

        const sentinel = path.join(dir, "synthetic-language-optional-epub.bin");
        const syntheticBytes = "synthetic optional EPUB bytes remain attached";
        writeFileSync(sentinel, syntheticBytes);
        const file = await new FileAssetRepository(db).upsertByPath({
          path: sentinel,
          sizeBytes: Buffer.byteLength(syntheticBytes),
        });
        await books.attachFormatAsset(editionId, file.id, "epub");
        await new OwnershipGraph(db).ingestLibraryFile(
          file.id,
          sentinel,
          await statIdentity(sentinel)
        );
        await identities.setExternalAlias(workId, {
          provider: "synthetic-language-test",
          namespace: "work",
          value: "SYNTHETIC-LANGUAGE-WORK-ALIAS",
          confidence: 1,
        });
        await identities.addTitleAlias(workId, "Synthetic translated language title", {
          language: "nl",
          type: "translated",
        });
        await runtime.engine.enqueue(
          "book.search",
          { resourceRef: `book-edition:${editionId}`, format: "pdf" },
          { idempotencyKey: "book-edition-language-edit-prior-job" }
        );

        const endpoint = (work = workId, edition = editionId) =>
          `/api/v1/books/works/${work}/editions/${edition}/language-metadata`;
        const getLanguage = (work = workId, edition = editionId) =>
          app.inject({ method: "GET", url: endpoint(work, edition), headers: { cookie } });
        const putLanguageRaw = (payload: unknown, work = workId, edition = editionId) => {
          const body = JSON.stringify(payload);
          if (body === undefined)
            throw new TypeError("Language metadata request is not JSON serializable");
          return app.inject({
            method: "PUT",
            url: endpoint(work, edition),
            headers: { cookie, "content-type": "application/json" },
            payload: body,
          });
        };
        const putLanguage = (
          expectedRevision: string,
          language: string | null,
          work = workId,
          edition = editionId
        ) => putLanguageRaw({ expectedRevision, changes: { language } }, work, edition);
        const nameEndpoint = `/api/v1/books/works/${workId}/editions/${editionId}/metadata`;
        const getName = () => app.inject({ method: "GET", url: nameEndpoint, headers: { cookie } });
        const putName = (payload: unknown) => {
          const body = JSON.stringify(payload);
          if (body === undefined)
            throw new TypeError("Edition name request is not JSON serializable");
          return app.inject({
            method: "PUT",
            url: nameEndpoint,
            headers: { cookie, "content-type": "application/json" },
            payload: body,
          });
        };
        const setDenyAllSideEffects = async (value: "0" | "1", updatedAt = nowIso()) => {
          await db
            .insertInto("app_settings")
            .values({ key: "runtime.denyAllSideEffects", value, updated_at: updatedAt })
            .onConflict((oc) => oc.column("key").doUpdateSet({ value, updated_at: updatedAt }))
            .execute();
        };
        await setDenyAllSideEffects("0");

        const snapshot = async () => ({
          identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
          authors: await db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
          works: await db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
          editions: await db.selectFrom("book_editions").selectAll().orderBy("id").execute(),
          audio: await db
            .selectFrom("audiobook_editions")
            .selectAll()
            .orderBy("identity_id")
            .execute(),
          aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
          conflicts: await db.selectFrom("identity_conflicts").selectAll().orderBy("id").execute(),
          titles: await db.selectFrom("title_aliases").selectAll().orderBy("id").execute(),
          targets: await db.selectFrom("book_format_targets").selectAll().orderBy("id").execute(),
          mappings: await db
            .selectFrom("edition_format_assets")
            .selectAll()
            .orderBy("edition_id")
            .orderBy("file_asset_id")
            .execute(),
          files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
          physicalFiles: await db.selectFrom("physical_files").selectAll().orderBy("id").execute(),
          claims: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
          jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
          fields: await db
            .selectFrom("book_edition_metadata_fields")
            .selectAll()
            .orderBy("edition_id")
            .orderBy("field")
            .execute(),
          settings: await db.selectFrom("app_settings").selectAll().orderBy("key").execute(),
          bytes: readFileSync(sentinel).toString("hex"),
        });

        return {
          app,
          audioEditionId,
          authorId,
          close: async () => {
            await runtime.stop();
            await app.close();
            await ctx.cleanup();
            rmSync(dir, { recursive: true, force: true });
          },
          db,
          editionId,
          foreignEditionId,
          getLanguage,
          getName,
          nonEbookEditionId,
          otherAuthorId,
          otherWorkId,
          printEditionId,
          putLanguage,
          putLanguageRaw,
          putName,
          setDenyAllSideEffects,
          siblingEditionId,
          snapshot,
          title: "Synthetic language metadata Work",
          workId,
        };
      } catch (error) {
        await runtime.stop();
        await app.close();
        await ctx.cleanup();
        rmSync(dir, { recursive: true, force: true });
        throw error;
      }
    }

    it("saves and clears language with manual evidence independent from Edition name", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        const initial = await f.getLanguage();
        expect(initial.statusCode, initial.body).toBe(200);
        const initialDto = initial.json();
        expect(Object.keys(initialDto).sort()).toEqual(
          ["workIdentityId", "editionId", "kind", "language", "field", "revision"].sort()
        );
        expect(Object.keys(initialDto.field).sort()).toEqual(
          ["value", "sourceProvider", "locked"].sort()
        );
        expect(initialDto).toMatchObject({
          workIdentityId: f.workId,
          editionId: f.editionId,
          kind: "ebook",
          language: "nl",
          field: { value: "nl", sourceProvider: null, locked: false },
        });
        expect(initialDto.revision).toMatch(/^[a-f0-9]{64}$/);

        const initialName = await f.getName();
        expect(initialName.statusCode, initialName.body).toBe(200);
        expect(initialName.json().editionName).toBeNull();
        const languageSaved = await f.putLanguage(initialDto.revision, "  EN-us  ");
        expect(languageSaved.statusCode, languageSaved.body).toBe(200);
        expect(languageSaved.json()).toMatchObject({
          workIdentityId: f.workId,
          editionId: f.editionId,
          kind: "ebook",
          language: "EN-us",
          field: { value: "EN-us", sourceProvider: "manual", locked: true },
        });
        expect(languageSaved.json().revision).toMatch(/^[a-f0-9]{64}$/);

        const nameSaved = await f.putName({
          expectedRevision: initialName.json().revision,
          changes: { editionName: "Collector’s Edition" },
        });
        expect(nameSaved.statusCode, nameSaved.body).toBe(200);
        expect(nameSaved.json().editionName).toBe("Collector’s Edition");
        const languageAfterName = await f.getLanguage();
        expect(languageAfterName.statusCode, languageAfterName.body).toBe(200);
        expect(languageAfterName.json()).toEqual(languageSaved.json());

        const afterSave = await f.snapshot();
        expect(afterSave.editions.find((row) => row.id === f.editionId)?.language).toBe("EN-us");
        expect(afterSave.editions.find((row) => row.id === f.editionId)?.edition_name).toBe(
          "Collector’s Edition"
        );
        expect(afterSave.editions.find((row) => row.id === f.siblingEditionId)?.language).toBe(
          "de"
        );
        expect(afterSave.editions.find((row) => row.id === f.siblingEditionId)?.edition_name).toBe(
          "Synthetic sibling name"
        );
        expect(afterSave.fields).toEqual([
          expect.objectContaining({
            edition_id: f.editionId,
            field: "editionName",
            value_json: JSON.stringify("Collector’s Edition"),
            source_provider: "manual",
            locked: 1,
          }),
          expect.objectContaining({
            edition_id: f.editionId,
            field: "language",
            value_json: JSON.stringify("EN-us"),
            source_provider: "manual",
            locked: 1,
          }),
        ]);
        const unaffected = (state: Awaited<ReturnType<typeof f.snapshot>>) => ({
          ...state,
          editions: state.editions.map((row) =>
            row.id === f.editionId
              ? (({ language: _language, edition_name: _editionName, ...rest }) => rest)(row)
              : row
          ),
          fields: state.fields.filter(
            (row) =>
              row.edition_id !== f.editionId ||
              (row.field !== "language" && row.field !== "editionName")
          ),
        });
        expect(unaffected(afterSave)).toEqual(unaffected(before));

        const cleared = await f.putLanguage(languageSaved.json().revision, null);
        expect(cleared.statusCode, cleared.body).toBe(200);
        expect(cleared.json()).toMatchObject({
          language: null,
          field: { value: null, sourceProvider: "manual", locked: true },
        });
        const afterClear = await f.snapshot();
        expect(afterClear.editions.find((row) => row.id === f.editionId)?.language).toBeNull();
        expect(afterClear.editions.find((row) => row.id === f.editionId)?.edition_name).toBe(
          "Collector’s Edition"
        );
        const languageEvidence = afterClear.fields.find(
          (row) => row.edition_id === f.editionId && row.field === "language"
        );
        expect(languageEvidence).toMatchObject({
          value_json: "null",
          source_provider: "manual",
          locked: 1,
        });
        expect(unaffected(afterClear)).toEqual(unaffected(before));
      } finally {
        await f.close();
      }
    });

    it("refuses a direct service save when the caller omits runtime authorization", async () => {
      const f = await fixture();
      try {
        const revision = (await f.getLanguage()).json().revision;
        const before = await f.snapshot();
        const saveWithoutAuthorizer = saveBookEditionLanguageMetadata as unknown as (
          db: Db,
          workId: string,
          editionId: string,
          expectedRevision: string,
          value: unknown,
          authorize: undefined
        ) => Promise<unknown>;
        await expect(
          saveWithoutAuthorizer(f.db, f.workId, f.editionId, revision, "es-MX", undefined)
        ).rejects.toThrow();
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("rejects stale no-op writes and permits only one competing language save", async () => {
      const f = await fixture();
      try {
        const initial = (await f.getLanguage()).json();
        const sameValue = await f.putLanguage(initial.revision, "nl");
        expect(sameValue.statusCode, sameValue.body).toBe(200);
        const beforeStale = await f.snapshot();
        const staleNoop = await f.putLanguage(initial.revision, "nl");
        expect(staleNoop.statusCode, staleNoop.body).toBe(409);
        expect(await f.snapshot()).toEqual(beforeStale);

        const current = (await f.getLanguage()).json();
        const results = await Promise.all([
          f.putLanguage(current.revision, "fr-CA"),
          f.putLanguage(current.revision, "pt-BR"),
        ]);
        expect(results.map((result) => result.statusCode).sort()).toEqual([200, 409]);
        const stored = await f.getLanguage();
        expect(stored.statusCode, stored.body).toBe(200);
        expect(["fr-CA", "pt-BR"]).toContain(stored.json().language);
        expect(stored.json().field).toEqual({
          value: stored.json().language,
          sourceProvider: "manual",
          locked: true,
        });
        const evidence = (await f.snapshot()).fields.filter(
          (row) => row.edition_id === f.editionId && row.field === "language"
        );
        expect(evidence).toHaveLength(1);
        expect(evidence[0]?.value_json).toBe(JSON.stringify(stored.json().language));
      } finally {
        await f.close();
      }
    });

    it("rejects unknown, omitted, coerced and out-of-grammar requests without writes", async () => {
      const f = await fixture();
      try {
        const initial = (await f.getLanguage()).json();
        const before = await f.snapshot();
        const valid = {
          expectedRevision: initial.revision,
          changes: { language: "en-US" },
        };
        const invalidPayloads: unknown[] = [
          {},
          { ...valid, unknown: true },
          { ...valid, changes: { ...valid.changes, unknown: "field" } },
          { expectedRevision: initial.revision },
          { expectedRevision: initial.revision, changes: {} },
          { expectedRevision: "not-a-revision", changes: { language: "en-US" } },
          { ...valid, changes: { language: 12 } },
          { ...valid, changes: { language: true } },
          { ...valid, changes: { language: "" } },
          { ...valid, changes: { language: "   " } },
          { ...valid, changes: { language: "English" } },
          { ...valid, changes: { language: "en-X" } },
          { ...valid, changes: { language: "en--US" } },
          { ...valid, changes: { language: "x-US" } },
          {
            ...valid,
            changes: { language: "eng-abcdefgh-abcdefgh-abcdefgh-abcdefgh" },
          },
          { ...valid, changes: { language: "en\n" } },
          { ...valid, changes: { language: "en\t" } },
          { ...valid, changes: { language: "en\u0000US" } },
          { ...valid, changes: { language: "en\u0085US" } },
        ];
        for (const payload of invalidPayloads) {
          const response = await f.putLanguageRaw(payload);
          expect(response.statusCode, JSON.stringify(payload) + ": " + response.body).toBe(400);
        }
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("refuses foreign, unsupported, missing and corrupt-parent Edition state", async () => {
      const f = await fixture();
      try {
        expect((await f.getLanguage(f.workId, f.foreignEditionId)).statusCode).toBe(409);
        expect((await f.getLanguage(f.workId, f.nonEbookEditionId)).statusCode).toBe(409);
        expect((await f.getLanguage(f.workId, f.printEditionId)).statusCode).toBe(409);
        expect((await f.getLanguage(f.workId, randomUUID())).statusCode).toBe(404);
        expect((await f.getLanguage(randomUUID(), randomUUID())).statusCode).toBe(404);

        const revision = (await f.getLanguage()).json().revision;
        for (const [identityId, wrongKind, restoreKind] of [
          [f.authorId, "work", "author"],
          [f.workId, "author", "work"],
        ] as const) {
          await f.db
            .updateTable("media_identities")
            .set({ kind: wrongKind })
            .where("id", "=", identityId)
            .execute();
          const before = await f.snapshot();
          expect((await f.getLanguage()).statusCode).toBe(409);
          const refused = await f.putLanguage(revision, "es-MX");
          expect(refused.statusCode, refused.body).toBe(409);
          expect(await f.snapshot()).toEqual(before);
          await f.db
            .updateTable("media_identities")
            .set({ kind: restoreKind })
            .where("id", "=", identityId)
            .execute();
        }
      } finally {
        await f.close();
      }
    });

    it("requires an administrator and denies writes in global Observe mode", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        const initial = (await f.getLanguage()).json();
        const body = {
          expectedRevision: initial.revision,
          changes: { language: "es-MX" },
        };
        await f.db
          .updateTable("users")
          .set({ role: "user" })
          .where("username", "=", "admin")
          .execute();
        expect((await f.putLanguageRaw(body)).statusCode).toBe(403);
        await f.db
          .updateTable("users")
          .set({ role: "admin" })
          .where("username", "=", "admin")
          .execute();

        await f.setDenyAllSideEffects("1");
        const denied = await f.putLanguageRaw(body);
        expect(denied.statusCode, denied.body).toBe(503);
        expect((await f.getLanguage()).statusCode).toBe(200);
        const original = before.settings.find((row) => row.key === "runtime.denyAllSideEffects");
        if (!original) throw new Error("The fixture must have an explicit non-Observe setting");
        await f.setDenyAllSideEffects("0", original.updated_at);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("fails closed on malformed or unknown manual language evidence", async () => {
      const f = await fixture();
      try {
        const initial = (await f.getLanguage()).json();
        const saved = await f.putLanguage(initial.revision, "fr-CA");
        expect(saved.statusCode, saved.body).toBe(200);
        const evidence = (await f.snapshot()).fields.find(
          (row) => row.edition_id === f.editionId && row.field === "language"
        );
        if (!evidence) throw new Error("Expected manual language evidence");

        for (const corrupted of [
          { value_json: "{invalid-json" },
          { source_provider: "unknown-provider" },
          { value_json: JSON.stringify("fr-FR") },
        ]) {
          await f.db
            .updateTable("book_edition_metadata_fields")
            .set(corrupted)
            .where("edition_id", "=", f.editionId)
            .where("field", "=", "language")
            .execute();
          const corrupt = await f.snapshot();
          expect((await f.getLanguage()).statusCode).toBe(409);
          const refused = await f.putLanguage(saved.json().revision, "nl-BE");
          expect(refused.statusCode, refused.body).toBe(409);
          expect(await f.snapshot()).toEqual(corrupt);
          await f.db
            .updateTable("book_edition_metadata_fields")
            .set({
              value_json: evidence.value_json,
              source_provider: evidence.source_provider,
              locked: evidence.locked,
              locked_at: evidence.locked_at,
              updated_at: evidence.updated_at,
            })
            .where("edition_id", "=", f.editionId)
            .where("field", "=", "language")
            .execute();
        }
      } finally {
        await f.close();
      }
    });

    it("rolls back canonical language and evidence when either SQL write fails", async () => {
      const f = await fixture();
      const updateFunction = "synthetic_book_language_fail_update";
      const updateTrigger = "synthetic_book_language_fail_update_trigger";
      const insertFunction = "synthetic_book_language_fail_insert";
      const insertTrigger = "synthetic_book_language_fail_insert_trigger";
      try {
        const revision = (await f.getLanguage()).json().revision;
        const before = await f.snapshot();
        if (dialect.name === "sqlite") {
          await sql
            .raw(
              `CREATE TRIGGER ${updateTrigger} BEFORE UPDATE OF language ON book_editions BEGIN SELECT RAISE(ABORT, 'synthetic language update failure'); END`
            )
            .execute(f.db);
        } else {
          await sql
            .raw(
              `CREATE FUNCTION ${updateFunction}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic language update failure'; END $$`
            )
            .execute(f.db);
          await sql
            .raw(
              `CREATE TRIGGER ${updateTrigger} BEFORE UPDATE OF language ON book_editions FOR EACH ROW EXECUTE FUNCTION ${updateFunction}()`
            )
            .execute(f.db);
        }
        const failedUpdate = await f.putLanguage(revision, "ja-JP");
        expect(failedUpdate.statusCode, failedUpdate.body).toBe(500);
        expect(await f.snapshot()).toEqual(before);

        if (dialect.name === "sqlite") {
          await sql.raw(`DROP TRIGGER IF EXISTS ${updateTrigger}`).execute(f.db);
          await sql
            .raw(
              `CREATE TRIGGER ${insertTrigger} BEFORE INSERT ON book_edition_metadata_fields WHEN NEW.field = 'language' BEGIN SELECT RAISE(ABORT, 'synthetic language evidence failure'); END`
            )
            .execute(f.db);
        } else {
          await sql.raw(`DROP TRIGGER IF EXISTS ${updateTrigger} ON book_editions`).execute(f.db);
          await sql.raw(`DROP FUNCTION IF EXISTS ${updateFunction}()`).execute(f.db);
          await sql
            .raw(
              `CREATE FUNCTION ${insertFunction}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic language evidence failure'; END $$`
            )
            .execute(f.db);
          await sql
            .raw(
              `CREATE TRIGGER ${insertTrigger} BEFORE INSERT ON book_edition_metadata_fields FOR EACH ROW WHEN (NEW.field = 'language') EXECUTE FUNCTION ${insertFunction}()`
            )
            .execute(f.db);
        }
        const failedEvidence = await f.putLanguage(revision, "ja-JP");
        expect(failedEvidence.statusCode, failedEvidence.body).toBe(500);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        if (dialect.name === "sqlite") {
          await sql.raw(`DROP TRIGGER IF EXISTS ${updateTrigger}`).execute(f.db);
          await sql.raw(`DROP TRIGGER IF EXISTS ${insertTrigger}`).execute(f.db);
        } else {
          await sql.raw(`DROP TRIGGER IF EXISTS ${updateTrigger} ON book_editions`).execute(f.db);
          await sql.raw(`DROP FUNCTION IF EXISTS ${updateFunction}()`).execute(f.db);
          await sql
            .raw(`DROP TRIGGER IF EXISTS ${insertTrigger} ON book_edition_metadata_fields`)
            .execute(f.db);
          await sql.raw(`DROP FUNCTION IF EXISTS ${insertFunction}()`).execute(f.db);
        }
        await f.close();
      }
    });

    it("rechecks Observe after the evidence write and rolls back the full transaction", async () => {
      const f = await fixture();
      const functionName = "synthetic_book_language_late_observe";
      const triggerName = "synthetic_book_language_late_observe_trigger";
      try {
        const revision = (await f.getLanguage()).json().revision;
        const before = await f.snapshot();
        if (dialect.name === "sqlite") {
          await sql
            .raw(
              `CREATE TRIGGER ${triggerName} AFTER INSERT ON book_edition_metadata_fields WHEN NEW.field = 'language' BEGIN UPDATE app_settings SET value = '1', updated_at = '2026-10-04T00:00:00.000Z' WHERE key = 'runtime.denyAllSideEffects'; END`
            )
            .execute(f.db);
        } else {
          await sql
            .raw(
              `CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE app_settings SET value = '1', updated_at = '2026-10-04T00:00:00.000Z' WHERE key = 'runtime.denyAllSideEffects'; RETURN NEW; END $$`
            )
            .execute(f.db);
          await sql
            .raw(
              `CREATE TRIGGER ${triggerName} AFTER INSERT ON book_edition_metadata_fields FOR EACH ROW WHEN (NEW.field = 'language') EXECUTE FUNCTION ${functionName}()`
            )
            .execute(f.db);
        }

        const denied = await f.putLanguage(revision, "es-MX");
        expect(denied.statusCode, denied.body).toBe(403);
        expect(denied.json().code).toBe("EFFECT_DENIED");
        expect(await f.snapshot()).toEqual(before);
      } finally {
        if (dialect.name === "sqlite") {
          await sql.raw(`DROP TRIGGER IF EXISTS ${triggerName}`).execute(f.db);
        } else {
          await sql
            .raw(`DROP TRIGGER IF EXISTS ${triggerName} ON book_edition_metadata_fields`)
            .execute(f.db);
          await sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`).execute(f.db);
        }
        await f.close();
      }
    });
  });
}
