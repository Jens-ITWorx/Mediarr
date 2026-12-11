import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { BookRepository, FileAssetRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { listWanted } from "./services/wanted.js";

for (const dialect of await testDialects()) {
  describe(`Book-local Wanted parent monitoring [${dialect.name}]`, () => {
    async function fixture() {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-book-parent-wanted-"));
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
      await app.ready();
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" },
      });
      const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
      const books = new BookRepository(db);
      const author = await books.createAuthor({ name: "Parent under review" });
      const otherAuthor = await books.createAuthor({ name: "Independent active parent" });
      const work = await books.addWork(author, { title: "Pinned Work" });
      const otherWork = await books.addWork(otherAuthor, { title: "Independent Work" });
      const edition = await books.addEdition(work, { kind: "ebook", isbn: "9780306406157" });
      await runtime.bookMonitoring.setTargets(work, [{ format: "pdf", editionId: edition }]);
      await runtime.bookMonitoring.setTargets(otherWork, [{ format: "epub" }]);
      const sentinel = path.join(dir, "untouched.bin");
      writeFileSync(sentinel, "synthetic unchanged book bytes");
      await new FileAssetRepository(db).upsertByPath({ path: sentinel, sizeBytes: 29 });
      await runtime.engine.enqueue(
        "book.search",
        { resourceRef: `book-work:${work}`, format: "pdf" },
        { idempotencyKey: "existing-book-intent" }
      );
      const snapshot = async () => ({
        authors: await db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
        works: await db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
        editions: await db.selectFrom("book_editions").selectAll().orderBy("id").execute(),
        targets: await db.selectFrom("book_format_targets").selectAll().orderBy("id").execute(),
        mappings: await db
          .selectFrom("edition_format_assets")
          .selectAll()
          .orderBy("edition_id")
          .orderBy("file_asset_id")
          .execute(),
        files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
        ownership: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
        jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
        bytes: readFileSync(sentinel).toString("hex"),
      });
      const checkWanted = async (included: boolean) => {
        const before = await snapshot();
        const response = await app.inject({
          method: "GET",
          url: "/api/v1/books/wanted",
          headers: { cookie },
        });
        expect(response.statusCode, response.body).toBe(200);
        const local = response.json().wanted as {
          workIdentityId: string;
          editionId: string | null;
        }[];
        const global = await listWanted(db, { domain: "book", state: "missing" });
        expect(local.some((target) => target.workIdentityId === work)).toBe(included);
        expect(global.items.some((item) => item.id === work)).toBe(included);
        expect(local.some((target) => target.workIdentityId === otherWork)).toBe(true);
        expect(global.items.some((item) => item.id === otherWork)).toBe(true);
        expect(await snapshot()).toEqual(before);
      };
      return {
        db,
        author,
        work,
        edition,
        checkWanted,
        async close() {
          await runtime.stop();
          await app.close();
          await ctx.cleanup();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    }

    it("excludes paused or corrupt Authors from Book-local counts just as global Wanted does", async () => {
      const f = await fixture();
      try {
        for (const monitored of [1, 0, 2, -1, 1]) {
          await f.db
            .updateTable("authors")
            .set({ monitored })
            .where("identity_id", "=", f.author)
            .execute();
          await f.checkWanted(monitored === 1);
        }
      } finally {
        await f.close();
      }
    });

    it("excludes paused or corrupt pinned Editions without changing the pin or durable intent", async () => {
      const f = await fixture();
      try {
        for (const monitored of [1, 0, 2, -1, 1]) {
          await f.db
            .updateTable("book_editions")
            .set({ monitored })
            .where("id", "=", f.edition)
            .execute();
          await f.checkWanted(monitored === 1);
        }
      } finally {
        await f.close();
      }
    });

    it("preserves the existing exact Work and format-target monitoring gates", async () => {
      const f = await fixture();
      try {
        for (const monitored of [0, 2, -1, 1]) {
          await f.db
            .updateTable("works")
            .set({ monitored })
            .where("identity_id", "=", f.work)
            .execute();
          await f.checkWanted(monitored === 1);
        }
        for (const monitored of [0, 2, -1, 1]) {
          await f.db
            .updateTable("book_format_targets")
            .set({ monitored })
            .where("work_identity_id", "=", f.work)
            .execute();
          await f.checkWanted(monitored === 1);
        }
      } finally {
        await f.close();
      }
    });

    it("keeps Wanted inspection readable for non-admins and Observe mode without effects", async () => {
      const f = await fixture();
      try {
        await f.db
          .updateTable("users")
          .set({ role: "user" })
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
        await f.checkWanted(true);
      } finally {
        await f.close();
      }
    });
  });
}
