import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, sql } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { BookRepository, FileAssetRepository } from "@mediarr/domain";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { listWanted } from "./services/wanted.js";

for (const dialect of await testDialects()) {
  describe(`Shared Book Work monitoring [${dialect.name}]`, () => {
    async function fixture() {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-work-monitoring-"));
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
      const repo = new BookRepository(db);
      const author = await repo.createAuthor({ name: "Shared parent" });
      const other = await repo.createAuthor({ name: "Other parent" });
      const work = await repo.addWork(author, { title: "Shared Book/Audio Work" });
      const sibling = await repo.addWork(author, { title: "Untouched sibling Work" });
      const otherWork = await repo.addWork(other, { title: "Other Work" });
      const edition = await repo.addEdition(work, { kind: "ebook" });
      await runtime.bookMonitoring.setTargets(work, [{ format: "pdf", editionId: edition }]);
      await runtime.bookMonitoring.setTargets(sibling, [{ format: "epub" }]);
      await runtime.bookMonitoring.setTargets(otherWork, [{ format: "epub" }]);
      const audioEdition = await new AudiobookRepository(db).createEdition({
        workIdentityId: work,
        narrators: ["Synthetic Narrator"],
      });
      const sentinel = path.join(dir, "synthetic.bin");
      writeFileSync(sentinel, "keep these synthetic bytes");
      const file = await new FileAssetRepository(db).upsertByPath({
        path: sentinel,
        sizeBytes: 26,
      });
      await repo.attachFormatAsset(edition, file.id, "epub");
      await runtime.engine.enqueue(
        "book.search",
        { resourceRef: `book-work:${work}`, format: "pdf" },
        { idempotencyKey: "prior-work-job" }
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
        representations: await db
          .selectFrom("audiobook_representations")
          .selectAll()
          .orderBy("id")
          .execute(),
        parts: await db.selectFrom("audiobook_parts").selectAll().orderBy("id").execute(),
        targets: await db.selectFrom("book_format_targets").selectAll().orderBy("id").execute(),
        mappings: await db
          .selectFrom("edition_format_assets")
          .selectAll()
          .orderBy("edition_id")
          .orderBy("file_asset_id")
          .execute(),
        files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
        claims: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
        jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
        bytes: readFileSync(sentinel).toString("hex"),
      });
      const body = (
        expectedMonitored: boolean,
        monitored: boolean,
        expectedAuthorMonitored = true
      ) => ({ expectedMonitored, monitored, expectedAuthorId: author, expectedAuthorMonitored });
      const put = (payload: Record<string, unknown>, id = work) =>
        app.inject({
          method: "PUT",
          url: `/api/v1/books/works/${id}/monitoring`,
          headers: { cookie },
          payload,
        });
      const detail = () =>
        app.inject({ method: "GET", url: `/api/v1/books/works/${work}`, headers: { cookie } });
      return {
        db,
        app,
        author,
        other,
        work,
        sibling,
        otherWork,
        audioEdition,
        cookie,
        put,
        body,
        detail,
        snapshot,
        async close() {
          await runtime.stop();
          await app.close();
          await ctx.cleanup();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    }

    it("changes only Work preference, preserving sibling/Book/Audio rows and existing mapped bytes/jobs", async () => {
      const f = await fixture();
      try {
        const original = await f.snapshot();
        for (const monitored of [false, true]) {
          const response = await f.put(f.body(!monitored, monitored));
          expect(response.statusCode, response.body).toBe(200);
          expect(response.json()).toEqual({
            ok: true,
            monitoring: { stored: monitored, author: true, effective: monitored },
          });
          const expected = {
            ...original,
            works: original.works.map((w) =>
              w.identity_id === f.work ? { ...w, monitored: monitored ? 1 : 0 } : w
            ),
          };
          expect(await f.snapshot()).toEqual(expected);
          expect((await f.detail()).json().work.monitoring).toEqual({
            stored: monitored,
            author: true,
            effective: monitored,
          });
          const wanted = await listWanted(f.db, { state: "missing" });
          expect(wanted.items.some((v) => v.id === f.work && v.domain === "book")).toBe(monitored);
          expect(
            wanted.items.some((v) => v.id === f.audioEdition && v.domain === "audiobook")
          ).toBe(monitored);
          expect(wanted.items.some((v) => v.id === f.sibling && v.domain === "book")).toBe(true);
          expect(wanted.items.some((v) => v.id === f.otherWork && v.domain === "book")).toBe(true);
          const local = await f.app.inject({
            method: "GET",
            url: "/api/v1/books/wanted",
            headers: { cookie: f.cookie },
          });
          expect(
            local.json().wanted.some((v: { workIdentityId: string }) => v.workIdentityId === f.work)
          ).toBe(monitored);
          expect(await f.snapshot()).toEqual(expected);
        }
      } finally {
        await f.close();
      }
    });

    it("allows stored preference editing under a paused Author while effective monitoring remains suppressed", async () => {
      const f = await fixture();
      try {
        await f.db
          .updateTable("authors")
          .set({ monitored: 0 })
          .where("identity_id", "=", f.author)
          .execute();
        const original = await f.snapshot();
        for (const monitored of [false, true]) {
          const response = await f.put(f.body(!monitored, monitored, false));
          expect(response.statusCode, response.body).toBe(200);
          expect(response.json().monitoring).toEqual({
            stored: monitored,
            author: false,
            effective: false,
          });
          expect((await f.detail()).json().work.monitoring).toEqual({
            stored: monitored,
            author: false,
            effective: false,
          });
          expect(await f.snapshot()).toEqual({
            ...original,
            works: original.works.map((w) =>
              w.identity_id === f.work ? { ...w, monitored: monitored ? 1 : 0 } : w
            ),
          });
        }
      } finally {
        await f.close();
      }
    });

    it("compares reviewed Work and parent even for no-op; stale, foreign, missing or corrupt state stays unchanged", async () => {
      const f = await fixture();
      try {
        const original = await f.snapshot();
        expect((await f.put(f.body(true, true))).statusCode).toBe(200);
        expect(await f.snapshot()).toEqual(original);
        for (const payload of [
          f.body(false, true),
          f.body(false, false),
          f.body(true, false, false),
          { ...f.body(true, true), expectedAuthorId: f.other },
        ]) {
          expect((await f.put(payload)).statusCode).toBe(409);
          expect(await f.snapshot()).toEqual(original);
        }
        expect((await f.put(f.body(true, false), "missing-work")).statusCode).toBe(404);
        for (const flag of [2, -1]) {
          await f.db
            .updateTable("works")
            .set({ monitored: flag })
            .where("identity_id", "=", f.work)
            .execute();
          const before = await f.snapshot();
          expect((await f.detail()).json().work.monitoring).toEqual({
            stored: null,
            author: true,
            effective: null,
          });
          for (const expected of [true, false])
            expect((await f.put(f.body(expected, true))).statusCode).toBe(409);
          expect(await f.snapshot()).toEqual(before);
        }
        await f.db
          .updateTable("works")
          .set({ monitored: 1 })
          .where("identity_id", "=", f.work)
          .execute();
        await f.db
          .updateTable("authors")
          .set({ monitored: 2 })
          .where("identity_id", "=", f.author)
          .execute();
        const before = await f.snapshot();
        expect((await f.detail()).json().work.monitoring).toEqual({
          stored: true,
          author: null,
          effective: null,
        });
        for (const expected of [true, false])
          expect((await f.put(f.body(true, false, expected))).statusCode).toBe(409);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("keeps strict inputs, administrator and Observe write gates closed", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        for (const payload of [
          { monitored: false },
          { ...f.body(true, false), unknown: true },
          { ...f.body(true, false), expectedAuthorId: null },
          { ...f.body(true, false), expectedAuthorMonitored: 1 },
          { ...f.body(true, false), monitored: "false" },
        ])
          expect((await f.put(payload)).statusCode).toBe(400);
        await f.db
          .updateTable("users")
          .set({ role: "user" })
          .where("username", "=", "admin")
          .execute();
        expect((await f.put(f.body(true, false))).statusCode).toBe(403);
        expect(await f.snapshot()).toEqual(before);
        await f.db
          .updateTable("users")
          .set({ role: "admin" })
          .where("username", "=", "admin")
          .execute();
        await f.db
          .insertInto("app_settings")
          .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
          .onConflict((oc) => oc.column("key").doUpdateSet({
            value: (eb) => eb.ref("excluded.value"),
            updated_at: (eb) => eb.ref("excluded.updated_at"),
          }))
          .execute();
        expect((await f.put(f.body(true, false))).statusCode).toBe(503);
        expect((await f.detail()).statusCode).toBe(200);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("admits one competing same-flag request without changing parent or descendants", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        const results = await Promise.all([f.put(f.body(true, false)), f.put(f.body(true, false))]);
        expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
        expect(await f.snapshot()).toEqual({
          ...before,
          works: before.works.map((w) => (w.identity_id === f.work ? { ...w, monitored: 0 } : w)),
        });
      } finally {
        await f.close();
      }
    });

    it("rolls back the Work preference when the Author changes during its CAS transaction", async () => {
      const f = await fixture();
      try {
        if (dialect.name === "sqlite") {
          await sql
            .raw(
              `CREATE TRIGGER monitoring_parent_change AFTER UPDATE OF monitored ON works WHEN NEW.monitored <> OLD.monitored BEGIN UPDATE authors SET monitored = 0 WHERE identity_id = NEW.author_identity_id; END`
            )
            .execute(f.db);
        } else {
          await sql
            .raw(
              `CREATE FUNCTION monitoring_parent_change() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE authors SET monitored = 0 WHERE identity_id = NEW.author_identity_id; RETURN NEW; END $$`
            )
            .execute(f.db);
          await sql
            .raw(
              `CREATE TRIGGER monitoring_parent_change AFTER UPDATE OF monitored ON works FOR EACH ROW WHEN (NEW.monitored <> OLD.monitored) EXECUTE FUNCTION monitoring_parent_change()`
            )
            .execute(f.db);
        }
        const before = await f.snapshot();
        expect((await f.put(f.body(true, false))).statusCode).toBe(409);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });
  });
}
