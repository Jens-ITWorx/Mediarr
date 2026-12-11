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
import { listWanted } from "./services/wanted.js";

for (const dialect of await testDialects()) {
  describe(`Book Edition monitoring [${dialect.name}]`, () => {
    async function fixture() {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-book-edition-monitoring-"));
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
      const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
      const books = new BookRepository(db);
      const author = await books.createAuthor({ name: "Edition monitoring author" });
      const otherAuthor = await books.createAuthor({ name: "Unrelated author" });
      const work = await books.addWork(author, { title: "Edition monitoring work" });
      const otherWork = await books.addWork(otherAuthor, { title: "Unrelated work" });
      const edition = await books.addEdition(work, { kind: "ebook", isbn: "9780306406157" });
      const siblingEdition = await books.addEdition(work, {
        kind: "ebook",
        isbn: "9780765326355",
      });
      const unrelatedEdition = await books.addEdition(otherWork, {
        kind: "ebook",
        isbn: "9780441013593",
      });
      const nonEbookEdition = await books.addEdition(work, {
        kind: "audiobook",
        narrator: "Synthetic narrator",
      });
      await runtime.bookMonitoring.setTargets(work, [
        { format: "pdf", editionId: edition },
        { format: "epub", requirement: "optional", editionId: edition },
      ]);
      await runtime.bookMonitoring.setTargets(otherWork, [
        { format: "pdf", editionId: unrelatedEdition },
      ]);
      const audioEdition = await new AudiobookRepository(db).createEdition({
        workIdentityId: work,
        narrators: ["Synthetic separate audiobook"],
      });
      const sentinel = path.join(dir, "synthetic-epub.bin");
      const syntheticBytes = "synthetic optional EPUB bytes stay attached";
      writeFileSync(sentinel, syntheticBytes);
      const file = await new FileAssetRepository(db).upsertByPath({
        path: sentinel,
        sizeBytes: Buffer.byteLength(syntheticBytes),
      });
      await books.attachFormatAsset(edition, file.id, "epub");
      await new OwnershipGraph(db).ingestLibraryFile(
        file.id,
        sentinel,
        await statIdentity(sentinel)
      );
      await runtime.engine.enqueue(
        "book.search",
        { resourceRef: `book-edition:${edition}`, format: "pdf" },
        { idempotencyKey: "book-edition-monitoring-prior-job" }
      );

      const snapshot = async () => ({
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
        bytes: readFileSync(sentinel).toString("hex"),
      });
      const body = (
        expectedMonitored: boolean,
        monitored: boolean,
        expectedWorkMonitored = true,
        expectedAuthorMonitored = true,
        expectedAuthorId = author
      ) => ({
        expectedMonitored,
        expectedWorkMonitored,
        expectedAuthorId,
        expectedAuthorMonitored,
        monitored,
      });
      const put = (payload: Record<string, unknown>, workId = work, editionId = edition) =>
        app.inject({
          method: "PUT",
          url: `/api/v1/books/works/${workId}/editions/${editionId}/monitoring`,
          headers: { cookie },
          payload,
        });
      const detail = (id = work) =>
        app.inject({ method: "GET", url: `/api/v1/books/works/${id}`, headers: { cookie } });
      const localWanted = async () => runtime.bookMonitoring.wanted(500);
      const globalBookWanted = async () => listWanted(db, { state: "missing", domain: "book" });
      const globalAudioWanted = async () =>
        listWanted(db, { state: "missing", domain: "audiobook" });
      return {
        db,
        app,
        runtime,
        author,
        otherAuthor,
        work,
        otherWork,
        edition,
        siblingEdition,
        unrelatedEdition,
        nonEbookEdition,
        audioEdition,
        cookie,
        body,
        put,
        detail,
        snapshot,
        localWanted,
        globalBookWanted,
        globalAudioWanted,
        async close() {
          await runtime.stop();
          await app.close();
          await ctx.cleanup();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    }

    it("pauses/resumes the pinned PDF Edition and changes only its stored flag", async () => {
      const f = await fixture();
      try {
        const original = await f.snapshot();
        const editionMonitoring = (id: string, editions: { id: string; monitoring?: unknown }[]) =>
          editions.find((item) => item.id === id)?.monitoring;
        const initial = await f.detail();
        expect(initial.statusCode, initial.body).toBe(200);
        expect(editionMonitoring(f.edition, initial.json().work.editions)).toEqual({
          stored: true,
          work: true,
          author: true,
          effective: true,
        });
        expect(editionMonitoring(f.nonEbookEdition, initial.json().work.editions)).toBeNull();
        expect(
          (await f.localWanted()).some(
            (item) =>
              item.workIdentityId === f.work &&
              item.editionId === f.edition &&
              item.format === "pdf"
          )
        ).toBe(true);
        expect((await f.globalBookWanted()).items.some((item) => item.id === f.work)).toBe(true);
        expect((await f.globalAudioWanted()).items.some((item) => item.id === f.audioEdition)).toBe(
          true
        );

        for (const monitored of [false, true]) {
          const response = await f.put(f.body(!monitored, monitored));
          expect(response.statusCode, response.body).toBe(200);
          expect(response.json()).toEqual({
            ok: true,
            monitoring: { stored: monitored, work: true, author: true, effective: monitored },
          });
          const expected = {
            ...original,
            editions: original.editions.map((row) =>
              row.id === f.edition ? { ...row, monitored: monitored ? 1 : 0 } : row
            ),
          };
          expect(await f.snapshot()).toEqual(expected);
          const detail = await f.detail();
          expect(editionMonitoring(f.edition, detail.json().work.editions)).toEqual({
            stored: monitored,
            work: true,
            author: true,
            effective: monitored,
          });
          expect(editionMonitoring(f.siblingEdition, detail.json().work.editions)).toEqual({
            stored: true,
            work: true,
            author: true,
            effective: true,
          });
          expect(editionMonitoring(f.nonEbookEdition, detail.json().work.editions)).toBeNull();
          expect(
            (await f.localWanted()).some(
              (item) =>
                item.workIdentityId === f.work &&
                item.editionId === f.edition &&
                item.format === "pdf"
            )
          ).toBe(monitored);
          expect((await f.globalBookWanted()).items.some((item) => item.id === f.work)).toBe(
            monitored
          );
          expect((await f.globalBookWanted()).items.some((item) => item.id === f.otherWork)).toBe(
            true
          );
          expect(
            (await f.globalAudioWanted()).items.some((item) => item.id === f.audioEdition)
          ).toBe(true);
          expect(await f.snapshot()).toEqual(expected);
        }
      } finally {
        await f.close();
      }
    });

    it("accepts an active no-op and refuses stale, foreign, wrong-kind or missing Edition state", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        const noop = await f.put(f.body(true, true));
        expect(noop.statusCode, noop.body).toBe(200);
        expect(await f.snapshot()).toEqual(before);
        for (const [payload, workId, editionId, status] of [
          [f.body(false, false), f.work, f.edition, 409],
          [f.body(true, false, false), f.work, f.edition, 409],
          [f.body(true, false, true, false), f.work, f.edition, 409],
          [f.body(true, false, true, true, f.otherAuthor), f.work, f.edition, 409],
          [f.body(true, false), f.work, f.unrelatedEdition, 409],
          [f.body(true, false), f.work, f.nonEbookEdition, 409],
          [f.body(true, false), f.work, randomUUID(), 404],
        ] as const) {
          const result = await f.put(payload, workId, editionId);
          expect(result.statusCode, result.body).toBe(status);
          expect(await f.snapshot()).toEqual(before);
        }
      } finally {
        await f.close();
      }
    });

    it("edits the stored Edition preference under paused parents without opening Wanted", async () => {
      const f = await fixture();
      try {
        for (const [workMonitored, authorMonitored] of [
          [false, true],
          [true, false],
          [false, false],
        ] as const) {
          await f.db
            .updateTable("works")
            .set({ monitored: workMonitored ? 1 : 0 })
            .where("identity_id", "=", f.work)
            .execute();
          await f.db
            .updateTable("authors")
            .set({ monitored: authorMonitored ? 1 : 0 })
            .where("identity_id", "=", f.author)
            .execute();
          const before = await f.snapshot();
          for (const monitored of [false, true]) {
            const response = await f.put(
              f.body(!monitored, monitored, workMonitored, authorMonitored)
            );
            expect(response.statusCode, response.body).toBe(200);
            expect(response.json()).toEqual({
              ok: true,
              monitoring: {
                stored: monitored,
                work: workMonitored,
                author: authorMonitored,
                effective: false,
              },
            });
            expect(await f.snapshot()).toEqual({
              ...before,
              editions: before.editions.map((row) =>
                row.id === f.edition ? { ...row, monitored: monitored ? 1 : 0 } : row
              ),
            });
            expect((await f.localWanted()).some((item) => item.workIdentityId === f.work)).toBe(
              false
            );
            expect((await f.globalBookWanted()).items.some((item) => item.id === f.work)).toBe(
              false
            );
          }
        }
      } finally {
        await f.close();
      }
    });

    it("reports corrupt Edition/Work/Author flags as unknown and refuses writes without mutation", async () => {
      const f = await fixture();
      try {
        for (const flag of [2, -1]) {
          await f.db
            .updateTable("book_editions")
            .set({ monitored: flag })
            .where("id", "=", f.edition)
            .execute();
          const before = await f.snapshot();
          const detail = await f.detail();
          expect(
            detail.json().work.editions.find((item: { id: string }) => item.id === f.edition)
              .monitoring
          ).toEqual({
            stored: null,
            work: true,
            author: true,
            effective: null,
          });
          expect((await f.put(f.body(true, false))).statusCode).toBe(409);
          expect(await f.snapshot()).toEqual(before);
        }
        await f.db
          .updateTable("book_editions")
          .set({ monitored: 1 })
          .where("id", "=", f.edition)
          .execute();

        for (const flag of [2, -1]) {
          await f.db
            .updateTable("works")
            .set({ monitored: flag })
            .where("identity_id", "=", f.work)
            .execute();
          const before = await f.snapshot();
          const detail = await f.detail();
          expect(
            detail.json().work.editions.find((item: { id: string }) => item.id === f.edition)
              .monitoring
          ).toEqual({
            stored: true,
            work: null,
            author: true,
            effective: null,
          });
          expect((await f.put(f.body(true, false))).statusCode).toBe(409);
          expect(await f.snapshot()).toEqual(before);
        }
        await f.db
          .updateTable("works")
          .set({ monitored: 1 })
          .where("identity_id", "=", f.work)
          .execute();

        for (const flag of [2, -1]) {
          await f.db
            .updateTable("authors")
            .set({ monitored: flag })
            .where("identity_id", "=", f.author)
            .execute();
          const before = await f.snapshot();
          const detail = await f.detail();
          expect(
            detail.json().work.editions.find((item: { id: string }) => item.id === f.edition)
              .monitoring
          ).toEqual({
            stored: true,
            work: true,
            author: null,
            effective: null,
          });
          expect((await f.put(f.body(true, false))).statusCode).toBe(409);
          expect(await f.snapshot()).toEqual(before);
        }
      } finally {
        await f.close();
      }
    });

    it("requires strict booleans, administrator access and active Observe writes", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        for (const payload of [
          {},
          { ...f.body(true, false), unknown: true },
          { ...f.body(true, false), expectedAuthorId: null },
          { ...f.body(true, false), expectedWorkMonitored: 1 },
          { ...f.body(true, false), expectedAuthorMonitored: "true" },
          { ...f.body(true, false), expectedMonitored: "true" },
          { ...f.body(true, false), monitored: "false" },
        ]) {
          const result = await f.put(payload);
          expect(result.statusCode, result.body).toBe(400);
        }
        await f.db
          .updateTable("users")
          .set({ role: "user" })
          .where("username", "=", "admin")
          .execute();
        expect((await f.put(f.body(true, false))).statusCode).toBe(403);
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
        expect((await f.put(f.body(true, true))).statusCode).toBe(503);
        expect((await f.detail()).statusCode).toBe(200);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("admits only one of two competing changes from the same reviewed state", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        const results = await Promise.all([f.put(f.body(true, false)), f.put(f.body(true, false))]);
        expect(results.map((result) => result.statusCode).sort()).toEqual([200, 409]);
        expect(await f.snapshot()).toEqual({
          ...before,
          editions: before.editions.map((row) =>
            row.id === f.edition ? { ...row, monitored: 0 } : row
          ),
        });
      } finally {
        await f.close();
      }
    });

    it("rolls back an Edition change when its Work parent changes inside the CAS transaction", async () => {
      const f = await fixture();
      try {
        if (dialect.name === "sqlite") {
          await sql
            .raw(
              `CREATE TRIGGER edition_monitoring_parent_change AFTER UPDATE OF monitored ON book_editions WHEN NEW.monitored <> OLD.monitored BEGIN UPDATE works SET monitored = 0 WHERE identity_id = NEW.work_identity_id; END`
            )
            .execute(f.db);
        } else {
          await sql
            .raw(
              `CREATE FUNCTION edition_monitoring_parent_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE works SET monitored = 0 WHERE identity_id = NEW.work_identity_id; RETURN NEW; END $$`
            )
            .execute(f.db);
          await sql
            .raw(
              `CREATE TRIGGER edition_monitoring_parent_change AFTER UPDATE OF monitored ON book_editions FOR EACH ROW WHEN (NEW.monitored <> OLD.monitored) EXECUTE FUNCTION edition_monitoring_parent_change()`
            )
            .execute(f.db);
        }
        const before = await f.snapshot();
        const response = await f.put(f.body(true, false));
        expect(response.statusCode, response.body).toBe(409);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });
  });
}
