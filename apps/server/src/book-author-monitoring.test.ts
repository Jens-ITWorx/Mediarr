import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { BookRepository, FileAssetRepository } from "@mediarr/domain";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { listWanted } from "./services/wanted.js";

for (const dialect of await testDialects()) {
  describe(`Book Author monitoring [${dialect.name}]`, () => {
    async function fixture() {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-author-monitoring-"));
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
      const author = await repo.createAuthor({ name: "Shared Book and Audio Author" });
      const other = await repo.createAuthor({ name: "Untouched other Author" });
      const work = await repo.addWork(author, { title: "Shared Work" });
      const sibling = await repo.addWork(author, { title: "Sibling Work" });
      const otherWork = await repo.addWork(other, { title: "Other Work" });
      const edition = await repo.addEdition(work, { kind: "ebook" });
      await runtime.bookMonitoring.setTargets(work, [{ format: "pdf", editionId: edition }]);
      await runtime.bookMonitoring.setTargets(sibling, [{ format: "epub" }]);
      await runtime.bookMonitoring.setTargets(otherWork, [{ format: "epub" }]);
      const audio = new AudiobookRepository(db);
      const audioEdition = await audio.createEdition({
        workIdentityId: work,
        narrators: ["Synthetic Narrator"],
      });
      const sentinel = path.join(dir, "synthetic.bin");
      writeFileSync(sentinel, "keep these synthetic bytes");
      const file = await new FileAssetRepository(db).upsertByPath({
        path: sentinel,
        sizeBytes: 26,
      });
      // A mapped optional format must survive changing the shared parent preference.
      await repo.attachFormatAsset(edition, file.id, "epub");
      await runtime.engine.enqueue(
        "book.search",
        { resourceRef: `book-work:${work}`, format: "pdf" },
        { idempotencyKey: "keep-existing-job" }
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
      const put = (payload: Record<string, unknown>, id = author) =>
        app.inject({
          method: "PUT",
          url: `/api/v1/books/authors/${id}/monitoring`,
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

    it("changes only Author preference and suppresses/resumes both Book and Audiobook Wanted", async () => {
      const f = await fixture();
      try {
        const original = await f.snapshot();
        for (const monitored of [false, true]) {
          const r = await f.put({ expectedMonitored: !monitored, monitored });
          expect(r.statusCode, r.body).toBe(200);
          expect(r.json()).toEqual({ ok: true, monitoring: { stored: monitored } });
          const expected = {
            ...original,
            authors: original.authors.map((a) =>
              a.identity_id === f.author ? { ...a, monitored: monitored ? 1 : 0 } : a
            ),
          };
          expect(await f.snapshot()).toEqual(expected);
          const d = await f.detail();
          expect(d.json().author.monitoring).toEqual({ stored: monitored });
          const local = await f.app.inject({
            method: "GET",
            url: "/api/v1/books/wanted",
            headers: { cookie: f.cookie },
          });
          expect(
            local.json().wanted.some((v: { workIdentityId: string }) => v.workIdentityId === f.work)
          ).toBe(monitored);
          expect(
            local
              .json()
              .wanted.some((v: { workIdentityId: string }) => v.workIdentityId === f.sibling)
          ).toBe(monitored);
          expect(
            local
              .json()
              .wanted.some((v: { workIdentityId: string }) => v.workIdentityId === f.otherWork)
          ).toBe(true);
          const wanted = await listWanted(f.db, { state: "missing" });
          expect(wanted.items.some((v) => v.id === f.work && v.domain === "book")).toBe(monitored);
          expect(
            wanted.items.some((v) => v.id === f.audioEdition && v.domain === "audiobook")
          ).toBe(monitored);
          expect(await f.snapshot()).toEqual(expected);
        }
      } finally {
        await f.close();
      }
    });

    it("checks old flag even for no-op and preserves every row on stale writes", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        expect((await f.put({ expectedMonitored: true, monitored: true })).statusCode).toBe(200);
        expect(await f.snapshot()).toEqual(before);
        for (const monitored of [false, true]) {
          expect((await f.put({ expectedMonitored: false, monitored })).statusCode).toBe(409);
          expect(await f.snapshot()).toEqual(before);
        }
        expect(
          (await f.put({ expectedMonitored: true, monitored: false }, "missing-author")).statusCode
        ).toBe(404);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("admits one of two competing requests for the same reviewed flag", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        const results = await Promise.all([
          f.put({ expectedMonitored: true, monitored: false }),
          f.put({ expectedMonitored: true, monitored: false }),
        ]);
        expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
        expect(await f.snapshot()).toEqual({
          ...before,
          authors: before.authors.map((a) =>
            a.identity_id === f.author ? { ...a, monitored: 0 } : a
          ),
        });
      } finally {
        await f.close();
      }
    });

    it("projects corrupt Author state as unavailable and refuses a guessed repair", async () => {
      const f = await fixture();
      try {
        for (const flag of [2, -1]) {
          await f.db
            .updateTable("authors")
            .set({ monitored: flag })
            .where("identity_id", "=", f.author)
            .execute();
          const before = await f.snapshot();
          expect((await f.detail()).json().author.monitoring).toEqual({ stored: null });
          const list = await f.app.inject({
            method: "GET",
            url: "/api/v1/books/authors",
            headers: { cookie: f.cookie },
          });
          expect(
            list.json().authors.find((a: { identityId: string }) => a.identityId === f.author)
              .monitoring
          ).toEqual({ stored: null });
          for (const expectedMonitored of [true, false])
            expect((await f.put({ expectedMonitored, monitored: true })).statusCode).toBe(409);
          expect(await f.snapshot()).toEqual(before);
        }
      } finally {
        await f.close();
      }
    });

    it("rejects unknown fields, missing expectations and coerced values without effects", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        for (const payload of [
          { monitored: false },
          { expectedMonitored: true, monitored: false, work: "guess" },
          { expectedMonitored: 1, monitored: false },
          { expectedMonitored: true, monitored: "false" },
          { expectedMonitored: true, monitored: null },
        ]) {
          expect((await f.put(payload)).statusCode).toBe(400);
          expect(await f.snapshot()).toEqual(before);
        }
      } finally {
        await f.close();
      }
    });

    it("keeps administrator and Observe write gates closed", async () => {
      const f = await fixture();
      try {
        await f.db
          .updateTable("users")
          .set({ role: "user" })
          .where("username", "=", "admin")
          .execute();
        const before = await f.snapshot();
        expect((await f.put({ expectedMonitored: true, monitored: false })).statusCode).toBe(403);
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
        expect((await f.put({ expectedMonitored: true, monitored: false })).statusCode).toBe(503);
        expect((await f.detail()).statusCode).toBe(200);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });
  });
}
