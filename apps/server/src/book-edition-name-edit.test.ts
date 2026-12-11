import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, sql } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { BookRepository, FileAssetRepository } from "@mediarr/domain";
import { OwnershipGraph, statIdentity } from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { resolveBookEditionName } from "../../web/src/lib/book-edition-name.js";

for (const dialect of await testDialects()) {
  describe(`Book Edition name Edit [${dialect.name}]`, () => {
    async function fixture() {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-book-edition-name-edit-"));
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
        const authorId = await books.createAuthor({ name: "Edition name Edit author" });
        const otherAuthorId = await books.createAuthor({ name: "Other Edition name Edit author" });
        const workId = await books.addWork(authorId, { title: "Edition name Edit work" });
        const otherWorkId = await books.addWork(otherAuthorId, {
          title: "Other Edition name Edit work",
        });
        const editionId = await books.addEdition(workId, {
          kind: "ebook",
          isbn: "9780306406157",
        });
        const siblingEditionId = await books.addEdition(workId, {
          kind: "ebook",
          isbn: "9780765326355",
        });
        const foreignEditionId = await books.addEdition(otherWorkId, {
          kind: "ebook",
          isbn: "9780441013593",
        });
        const nonEbookEditionId = await books.addEdition(workId, {
          kind: "audiobook",
          narrator: "Synthetic edition-name narrator",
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

        const sentinel = path.join(dir, "synthetic-optional-epub.bin");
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
        await runtime.engine.enqueue(
          "book.search",
          { resourceRef: `book-edition:${editionId}`, format: "pdf" },
          { idempotencyKey: "book-edition-name-edit-prior-job" }
        );

        const endpoint = (work = workId, edition = editionId) =>
          `/api/v1/books/works/${work}/editions/${edition}/metadata`;
        const get = (work = workId, edition = editionId) =>
          app.inject({ method: "GET", url: endpoint(work, edition), headers: { cookie } });
        const detail = () =>
          app.inject({ method: "GET", url: `/api/v1/books/works/${workId}`, headers: { cookie } });
        const putRaw = (payload: unknown, work = workId, edition = editionId) => {
          const body = JSON.stringify(payload);
          if (body === undefined)
            throw new TypeError("Edition metadata request is not JSON serializable");
          return app.inject({
            method: "PUT",
            url: endpoint(work, edition),
            headers: { cookie, "content-type": "application/json" },
            payload: body,
          });
        };
        const put = (
          expectedRevision: string,
          editionName: string | null,
          work = workId,
          edition = editionId
        ) => putRaw({ expectedRevision, changes: { editionName } }, work, edition);
        const putMonitoring = (monitored: boolean) =>
          app.inject({
            method: "PUT",
            url: `/api/v1/books/works/${workId}/editions/${editionId}/monitoring`,
            headers: { cookie },
            payload: {
              expectedMonitored: true,
              expectedWorkMonitored: true,
              expectedAuthorId: authorId,
              expectedAuthorMonitored: true,
              monitored,
            },
          });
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
          detail,

          editionId,
          foreignEditionId,
          get,
          nonEbookEditionId,
          otherAuthorId,
          otherWorkId,
          put,
          putMonitoring,
          putRaw,
          siblingEditionId,
          snapshot,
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

    const withoutMetadataEdits = (
      current: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>["snapshot"]>>
    ) => ({
      ...current,
      editions: [],
      fields: [],
    });

    it("reads, saves and clears the Edition name with scoped manual provenance", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        const initial = await f.get();
        expect(initial.statusCode, initial.body).toBe(200);
        expect(initial.json()).toMatchObject({
          workIdentityId: f.workId,
          editionId: f.editionId,
          kind: "ebook",
          editionName: null,
          field: { value: null, sourceProvider: null, locked: false },
        });
        expect(initial.json().revision).toMatch(/^[a-f0-9]{64}$/);
        const initialDetail = await f.detail();
        expect(initialDetail.statusCode, initialDetail.body).toBe(200);
        const initialWork = initialDetail.json().work;
        const initialEdition = initialWork.editions.find(
          (candidate: { id: string }) => candidate.id === f.editionId
        );
        expect(
          resolveBookEditionName(initialWork, initialEdition, initial.json(), f.workId, f.editionId)
        ).toEqual({
          workId: f.workId,
          editionId: f.editionId,
          editionName: null,
          field: { value: null, sourceProvider: null, locked: false },
          revision: initial.json().revision,
        });

        const saved = await f.put(initial.json().revision, "  Collector’s Edition  ");
        expect(saved.statusCode, saved.body).toBe(200);
        expect(saved.json()).toMatchObject({
          workIdentityId: f.workId,
          editionId: f.editionId,
          kind: "ebook",
          editionName: "Collector’s Edition",
          field: { value: "Collector’s Edition", sourceProvider: "manual", locked: true },
        });
        expect(saved.json().revision).toMatch(/^[a-f0-9]{64}$/);
        expect((await f.get()).json()).toEqual(saved.json());
        const savedDetail = await f.detail();
        expect(savedDetail.statusCode, savedDetail.body).toBe(200);
        const savedWork = savedDetail.json().work;
        const savedEdition = savedWork.editions.find(
          (candidate: { id: string }) => candidate.id === f.editionId
        );
        expect(
          resolveBookEditionName(savedWork, savedEdition, saved.json(), f.workId, f.editionId)
        ).toEqual({
          workId: f.workId,
          editionId: f.editionId,
          editionName: "Collector’s Edition",
          field: { value: "Collector’s Edition", sourceProvider: "manual", locked: true },
          revision: saved.json().revision,
        });

        const afterSave = await f.snapshot();
        expect(afterSave.editions.find((row) => row.id === f.editionId)?.edition_name).toBe(
          "Collector’s Edition"
        );
        expect(afterSave.editions.filter((row) => row.id !== f.editionId)).toEqual(
          before.editions.filter((row) => row.id !== f.editionId)
        );
        expect(withoutMetadataEdits(afterSave)).toEqual(withoutMetadataEdits(before));
        const savedEvidence = afterSave.fields;
        expect(savedEvidence).toHaveLength(1);
        const savedEvidenceRow = savedEvidence[0];
        if (!savedEvidenceRow) throw new Error("Expected the saved Edition authority row");
        expect(savedEvidenceRow).toMatchObject({
          edition_id: f.editionId,
          field: "editionName",
          value_json: JSON.stringify("Collector’s Edition"),
          source_provider: "manual",
          locked: 1,
        });
        for (const timestamp of [savedEvidenceRow.locked_at, savedEvidenceRow.updated_at]) {
          expect(Number.isFinite(Date.parse(timestamp))).toBe(true);
          expect(new Date(timestamp).toISOString()).toBe(timestamp);
        }

        const cleared = await f.put(saved.json().revision, null);
        expect(cleared.statusCode, cleared.body).toBe(200);
        expect(cleared.json()).toMatchObject({
          editionName: null,
          field: { value: null, sourceProvider: "manual", locked: true },
        });
        expect((await f.get()).json()).toEqual(cleared.json());
        const afterClear = await f.snapshot();
        expect(afterClear.editions.find((row) => row.id === f.editionId)?.edition_name).toBeNull();
        expect(withoutMetadataEdits(afterClear)).toEqual(withoutMetadataEdits(before));
        expect(afterClear.fields).toHaveLength(1);
        const clearedEvidenceRow = afterClear.fields[0];
        if (!clearedEvidenceRow) throw new Error("Expected the cleared Edition authority row");
        expect(clearedEvidenceRow).toMatchObject({
          edition_id: f.editionId,
          field: "editionName",
          value_json: "null",
          source_provider: "manual",
          locked: 1,
        });
      } finally {
        await f.close();
      }
    });

    it("rejects a stale same-value no-op without refreshing manual authority", async () => {
      const f = await fixture();
      try {
        const initial = (await f.get()).json();
        const first = await f.put(initial.revision, "Manual Edition");
        expect(first.statusCode, first.body).toBe(200);
        const beforeStale = await f.snapshot();
        const staleNoop = await f.put(initial.revision, "Manual Edition");
        expect(staleNoop.statusCode, staleNoop.body).toBe(409);
        expect(await f.snapshot()).toEqual(beforeStale);
      } finally {
        await f.close();
      }
    });

    it("allows only one competing save from the same reviewed revision", async () => {
      const f = await fixture();
      try {
        const initial = (await f.get()).json();
        const results = await Promise.all([
          f.put(initial.revision, "Edition A"),
          f.put(initial.revision, "Edition B"),
        ]);
        expect(results.map((result) => result.statusCode).sort()).toEqual([200, 409]);
        const current = (await f.get()).json();
        expect(["Edition A", "Edition B"]).toContain(current.editionName);
        expect(current.field).toEqual({
          value: current.editionName,
          sourceProvider: "manual",
          locked: true,
        });
        const rows = (await f.snapshot()).fields;
        expect(rows).toHaveLength(1);
        const currentEvidenceRow = rows[0];
        if (!currentEvidenceRow) throw new Error("Expected the current Edition authority row");
        expect(currentEvidenceRow.value_json).toBe(JSON.stringify(current.editionName));
      } finally {
        await f.close();
      }
    });

    it("does not stale a descriptive name revision when only Edition monitoring changes", async () => {
      const f = await fixture();
      try {
        const initial = (await f.get()).json();
        const before = await f.snapshot();
        const monitoring = await f.putMonitoring(false);
        expect(monitoring.statusCode, monitoring.body).toBe(200);
        const saved = await f.put(initial.revision, "Metadata save after pause");
        expect(saved.statusCode, saved.body).toBe(200);
        expect(saved.json().editionName).toBe("Metadata save after pause");
        const snapshot = await f.snapshot();
        expect(snapshot.editions.find((row) => row.id === f.editionId)?.monitored).toBe(0);
        expect(snapshot.editions.find((row) => row.id === f.editionId)?.edition_name).toBe(
          "Metadata save after pause"
        );
        expect(snapshot.targets).toEqual(before.targets);
        expect(snapshot.editions).toEqual(
          before.editions.map((row) =>
            row.id === f.editionId
              ? { ...row, monitored: 0, edition_name: "Metadata save after pause" }
              : row
          )
        );
        expect(withoutMetadataEdits(snapshot)).toEqual(withoutMetadataEdits(before));
        const savedEvidenceRow = snapshot.fields[0];
        if (!savedEvidenceRow) throw new Error("Expected the paused Edition authority row");
        expect(savedEvidenceRow.source_provider).toBe("manual");
      } finally {
        await f.close();
      }
    });

    it("refuses foreign, wrong-kind, missing and corrupt-parent Edition state", async () => {
      const f = await fixture();
      try {
        expect((await f.get(f.workId, f.foreignEditionId)).statusCode).toBe(409);
        expect((await f.get(f.workId, f.nonEbookEditionId)).statusCode).toBe(409);
        expect((await f.get(f.workId, randomUUID())).statusCode).toBe(404);
        expect((await f.get(randomUUID(), randomUUID())).statusCode).toBe(404);

        const initialRevision = (await f.get()).json().revision;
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
          expect((await f.get()).statusCode).toBe(409);
          const refused = await f.put(initialRevision, "Should not write");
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

    it("rejects malformed and unknown payloads without changing Edition state", async () => {
      const f = await fixture();
      try {
        const initial = (await f.get()).json();
        const before = await f.snapshot();
        const valid = {
          expectedRevision: initial.revision,
          changes: { editionName: "Valid name" },
        };
        const invalidPayloads: unknown[] = [
          {},
          { ...valid, unknown: true },
          { ...valid, changes: { ...valid.changes, unknown: "field" } },
          { expectedRevision: initial.revision },
          { expectedRevision: "bad", changes: { editionName: "Valid name" } },
          { expectedRevision: initial.revision, changes: {} },
          { ...valid, changes: { editionName: 12 } },
          { ...valid, changes: { editionName: "" } },
          { ...valid, changes: { editionName: "   " } },
          { ...valid, changes: { editionName: "x".repeat(301) } },
          { ...valid, changes: { editionName: "line\nfeed" } },
          { ...valid, changes: { editionName: "\u0085control" } },
        ];
        for (const payload of invalidPayloads) {
          const response = await f.putRaw(payload);
          expect(response.statusCode, JSON.stringify(payload) + ": " + response.body).toBe(400);
        }
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("requires administrator access and an active Observe write mode", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        await f.db
          .updateTable("users")
          .set({ role: "user" })
          .where("username", "=", "admin")
          .execute();
        const body = {
          expectedRevision: (await f.get()).json().revision,
          changes: { editionName: "No" },
        };
        expect((await f.putRaw(body)).statusCode).toBe(403);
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
        expect((await f.putRaw(body)).statusCode).toBe(503);
        expect((await f.get()).statusCode).toBe(200);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("rolls back Edition and authority together when the Edition write fails", async () => {
      const f = await fixture();
      const functionName = "book_edition_name_test_fail_update";
      const triggerName = "book_edition_name_test_fail_update_trigger";
      try {
        const revision = (await f.get()).json().revision;
        const before = await f.snapshot();
        if (dialect.name === "sqlite") {
          await sql
            .raw(
              `CREATE TRIGGER ${triggerName} BEFORE UPDATE OF edition_name ON book_editions BEGIN SELECT RAISE(ABORT, 'synthetic Edition update failure'); END`
            )
            .execute(f.db);
        } else {
          await sql
            .raw(
              `CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic Edition update failure'; END $$`
            )
            .execute(f.db);
          await sql
            .raw(
              `CREATE TRIGGER ${triggerName} BEFORE UPDATE OF edition_name ON book_editions FOR EACH ROW EXECUTE FUNCTION ${functionName}()`
            )
            .execute(f.db);
        }
        const response = await f.put(revision, "Must roll back");
        expect(response.statusCode, response.body).toBe(500);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        if (dialect.name === "sqlite") {
          await sql.raw(`DROP TRIGGER IF EXISTS ${triggerName}`).execute(f.db);
        } else {
          await sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON book_editions`).execute(f.db);
          await sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`).execute(f.db);
        }
        await f.close();
      }
    });

    it("rolls back Edition and authority together when manual evidence insertion fails", async () => {
      const f = await fixture();
      const functionName = "book_edition_name_test_fail_insert";
      const triggerName = "book_edition_name_test_fail_insert_trigger";
      try {
        const revision = (await f.get()).json().revision;
        const before = await f.snapshot();
        if (dialect.name === "sqlite") {
          await sql
            .raw(
              `CREATE TRIGGER ${triggerName} BEFORE INSERT ON book_edition_metadata_fields BEGIN SELECT RAISE(ABORT, 'synthetic evidence insert failure'); END`
            )
            .execute(f.db);
        } else {
          await sql
            .raw(
              `CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic evidence insert failure'; END $$`
            )
            .execute(f.db);
          await sql
            .raw(
              `CREATE TRIGGER ${triggerName} BEFORE INSERT ON book_edition_metadata_fields FOR EACH ROW EXECUTE FUNCTION ${functionName}()`
            )
            .execute(f.db);
        }
        const response = await f.put(revision, "Must roll back");
        expect(response.statusCode, response.body).toBe(500);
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

    it("rolls back a Work reparented by an Edition-name trigger", async () => {
      const f = await fixture();
      const functionName = "book_edition_name_test_reparent_work";
      const triggerName = "book_edition_name_test_reparent_work_trigger";
      const otherAuthorId = f.otherAuthorId.replaceAll("'", "''");
      try {
        const revision = (await f.get()).json().revision;
        const before = await f.snapshot();
        if (dialect.name === "sqlite") {
          await sql
            .raw(
              `CREATE TRIGGER ${triggerName} AFTER UPDATE OF edition_name ON book_editions WHEN NEW.edition_name IS NOT OLD.edition_name BEGIN UPDATE works SET author_identity_id = '${otherAuthorId}' WHERE identity_id = NEW.work_identity_id; END`
            )
            .execute(f.db);
        } else {
          await sql
            .raw(
              `CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE works SET author_identity_id = '${otherAuthorId}' WHERE identity_id = NEW.work_identity_id; RETURN NEW; END $$`
            )
            .execute(f.db);
          await sql
            .raw(
              `CREATE TRIGGER ${triggerName} AFTER UPDATE OF edition_name ON book_editions FOR EACH ROW WHEN (NEW.edition_name IS DISTINCT FROM OLD.edition_name) EXECUTE FUNCTION ${functionName}()`
            )
            .execute(f.db);
        }

        const response = await f.put(revision, "Attempt to reparent Work");
        expect(response.statusCode, response.body).toBe(409);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        if (dialect.name === "sqlite") {
          await sql.raw(`DROP TRIGGER IF EXISTS ${triggerName}`).execute(f.db);
        } else {
          await sql.raw(`DROP TRIGGER IF EXISTS ${triggerName} ON book_editions`).execute(f.db);
          await sql.raw(`DROP FUNCTION IF EXISTS ${functionName}()`).execute(f.db);
        }
        await f.close();
      }
    });

    it("fails closed when stored manual Edition evidence is corrupt", async () => {
      const f = await fixture();
      try {
        const initial = (await f.get()).json();
        const saved = await f.put(initial.revision, "Verified manual name");
        expect(saved.statusCode, saved.body).toBe(200);
        await f.db
          .updateTable("book_edition_metadata_fields")
          .set({ value_json: "{invalid-json" })
          .where("edition_id", "=", f.editionId)
          .where("field", "=", "editionName")
          .execute();
        const corrupt = await f.snapshot();
        expect((await f.get()).statusCode).toBe(409);
        const refused = await f.put(saved.json().revision, "Attempted overwrite");
        expect(refused.statusCode, refused.body).toBe(409);
        expect(await f.snapshot()).toEqual(corrupt);
      } finally {
        await f.close();
      }
    });

    it("fails closed on a legacy Edition name that violates the current edit contract", async () => {
      const f = await fixture();
      try {
        const initial = (await f.get()).json();
        await f.db
          .updateTable("book_editions")
          .set({ edition_name: " Legacy name with leading space" })
          .where("id", "=", f.editionId)
          .execute();
        const corrupt = await f.snapshot();
        expect((await f.get()).statusCode).toBe(409);
        const refused = await f.put(initial.revision, "Safe replacement");
        expect(refused.statusCode, refused.body).toBe(409);
        expect(await f.snapshot()).toEqual(corrupt);
      } finally {
        await f.close();
      }
    });
  });
}
