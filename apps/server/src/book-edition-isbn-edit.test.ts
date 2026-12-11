import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { sql } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

describe.each(await testDialects())("Book Edition ISBN API [$name]", ({ name, create }) => {
  async function fixture() {
    const ctx = await create();
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-isbn-edit-"));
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
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/v1/operations/observe",
          headers: { cookie },
          payload: { enabled: false },
        })
      ).statusCode
    ).toBe(200);
    const books = new BookRepository(db);
    const workId = await books.addWork(await books.createAuthor({ name: "ISBN API author" }), {
      title: "ISBN API Work",
    });
    const editionId = await books.addEdition(workId, { kind: "ebook", isbn: "9780306406157" });
    const url = `/api/v1/books/works/${workId}/editions/${editionId}/isbn-metadata`;
    const read = () => app.inject({ method: "GET", url, headers: { cookie } });
    const save = (payload: unknown) =>
      app.inject({
        method: "PUT",
        url,
        headers: { cookie, "content-type": "application/json" },
        payload: JSON.stringify(payload),
      });
    const snapshot = async () => ({
      editions: await db.selectFrom("book_editions").selectAll().execute(),
      fields: await db.selectFrom("book_edition_metadata_fields").selectAll().execute(),
      jobs: await db.selectFrom("jobs").selectAll().execute(),
      aliases: await db.selectFrom("external_aliases").selectAll().execute(),
    });
    return {
      db,
      app,
      runtime,
      read,
      save,
      snapshot,
      editionId,
      close: async () => {
        await runtime.stop();
        await app.close();
        await ctx.cleanup();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  it("reads, edits and explicitly clears only the reviewed unused ebook ISBN", async () => {
    const f = await fixture();
    try {
      const read = await f.read();
      expect(read.statusCode, read.body).toBe(200);
      const before = read.json<{ revision: string }>();
      const changed = await f.save({
        expectedRevision: before.revision,
        changes: { isbn: "0-306-40615-2" },
      });
      expect(changed.statusCode, changed.body).toBe(200);
      expect(changed.json()).toMatchObject({
        isbn: "0-306-40615-2",
        field: { value: "0-306-40615-2", sourceProvider: "manual", locked: true },
      });
      expect(
        (await f.save({ expectedRevision: before.revision, changes: { isbn: "9780765326355" } }))
          .statusCode
      ).toBe(409);
      const clear = await f.save({
        expectedRevision: changed.json<{ revision: string }>().revision,
        changes: { isbn: null },
      });
      expect(clear.statusCode, clear.body).toBe(200);
      expect(clear.json()).toMatchObject({
        isbn: null,
        field: { value: null, sourceProvider: "manual", locked: true },
      });
      expect((await f.snapshot()).jobs).toEqual([]);
      expect((await f.snapshot()).aliases).toEqual([]);
    } finally {
      await f.close();
    }
  });

  it("rejects invalid and extra request fields without changing metadata", async () => {
    const f = await fixture();
    try {
      const response = await f.read();
      expect(response.statusCode, response.body).toBe(200);
      const expectedRevision = response.json<{ revision: string }>().revision;
      const before = await f.snapshot();
      for (const payload of [
        { expectedRevision, changes: { isbn: "9780306406158" } },
        { expectedRevision, changes: {} },
        { expectedRevision, changes: { isbn: null, language: "nl" } },
        { expectedRevision, changes: { isbn: null }, editionId: f.editionId },
      ])
        expect((await f.save(payload)).statusCode).toBe(400);
      expect(await f.snapshot()).toEqual(before);
    } finally {
      await f.close();
    }
  });

  it("rechecks the actor after the final runtime grant returns", async () => {
    const f = await fixture();
    try {
      const response = await f.read();
      const before = await f.snapshot();
      const authorize = f.runtime.authorizeDatabaseMutation;
      let calls = 0;
      vi.spyOn(f.runtime, "authorizeDatabaseMutation").mockImplementation(async (trx, op) => {
        const grant = await authorize(trx, op);
        if (op === "books.edition.isbn.edit" && ++calls === 2)
          await trx
            .updateTable("users")
            .set({ role: "user" })
            .where("username", "=", "admin")
            .execute();
        return grant;
      });
      const result = await f.save({
        expectedRevision: response.json<{ revision: string }>().revision,
        changes: { isbn: "9780765326355" },
      });
      expect(calls).toBe(2);
      expect(result.statusCode, result.body).toBe(403);
      expect(await f.snapshot()).toEqual(before);
    } finally {
      await f.close();
    }
  });

  it.each(["role", "session", "observe"] as const)(
    "rechecks %s after writing and rolls back ISBN and authority together",
    async (state) => {
      const f = await fixture();
      try {
        const response = await f.read();
        expect(response.statusCode, response.body).toBe(200);
        const before = await f.snapshot();
        const update =
          state === "role"
            ? "update users set role = 'user' where username = 'admin'"
            : state === "session"
              ? "delete from sessions"
              : "update app_settings set value = '1' where key = 'runtime.denyAllSideEffects'";
        if (name === "sqlite")
          await sql
            .raw(
              `create trigger isbn_authority_flip after insert on book_edition_metadata_fields begin ${update}; end`
            )
            .execute(f.db);
        else {
          await sql
            .raw(
              `create function isbn_authority_flip() returns trigger language plpgsql as $$ begin ${update}; return NEW; end $$`
            )
            .execute(f.db);
          await sql
            .raw(
              `create trigger isbn_authority_flip after insert on book_edition_metadata_fields for each row execute function isbn_authority_flip()`
            )
            .execute(f.db);
        }
        const saved = await f.save({
          expectedRevision: response.json<{ revision: string }>().revision,
          changes: { isbn: "9780765326355" },
        });
        expect(saved.statusCode, saved.body).toBe(403);
        expect(await f.snapshot()).toEqual(before);
        expect((await f.read()).statusCode).toBe(200);
      } finally {
        await f.close();
      }
    }
  );
});
