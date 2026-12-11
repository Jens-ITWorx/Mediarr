import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, sql } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import {
  AudiobookRepository,
  audiobookImportBinding,
  type AudiobookFulfillmentPayload,
} from "@mediarr/audiobooks";
import { importOperationsForPlan, type ImportPlan } from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

for (const dialect of await testDialects()) {
  describe(`Audiobook publisher Edit [${dialect.name}]`, () => {
    async function fixture() {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-audiobook-publisher-"));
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
      const repo = new AudiobookRepository(db);
      const authorId = await repo.findOrCreateAuthor({ name: "Synthetic publisher author" });
      const workId = await repo.findOrCreateWork(authorId, { title: "Synthetic publisher Work" });
      const editionId = await repo.createEdition({
        workIdentityId: workId,
        publisher: "Original publisher",
        narrators: ["Synthetic narrator"],
      });
      const siblingId = await repo.createEdition({
        workIdentityId: workId,
        publisher: "Sibling publisher",
      });
      await repo.setManualLocks(editionId, ["narrators"]);
      const sentinel = path.join(dir, "untouched-fixture.bin");
      writeFileSync(sentinel, "synthetic media bytes remain unchanged");
      const deny = async (value: string) => {
        await db
          .insertInto("app_settings")
          .values({ key: "runtime.denyAllSideEffects", value, updated_at: nowIso() })
          .onConflict((oc) => oc.column("key").doUpdateSet({ value, updated_at: nowIso() }))
          .execute();
      };
      await deny("0");
      const endpoint = (id = editionId) => `/api/v1/audiobooks/${id}/publisher-metadata`;
      const get = (id = editionId) =>
        app.inject({ method: "GET", url: endpoint(id), headers: { cookie } });
      const put = (expectedRevision: string, publisher: unknown, id = editionId) =>
        app.inject({
          method: "PUT",
          url: endpoint(id),
          headers: { cookie },
          payload: { expectedRevision, changes: { publisher } },
        });
      const graph = async () => ({
        identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
        works: await db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
        authors: await db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
        aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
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
        chapters: await db.selectFrom("audiobook_chapters").selectAll().orderBy("id").execute(),
        parts: await db.selectFrom("audiobook_parts").selectAll().orderBy("id").execute(),
        files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
        jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
        bytes: readFileSync(sentinel).toString("hex"),
      });
      return {
        app,
        cookie,
        db,
        runtime,
        repo,
        authorId,
        workId,
        editionId,
        siblingId,
        get,
        put,
        deny,
        graph,
        async close() {
          await runtime.stop();
          await app.close();
          await ctx.cleanup();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    }

    type Fixture = Awaited<ReturnType<typeof fixture>>;
    const chapterDraft = (title = "Reviewed correction") => [
      { idx: 0, title, startSeconds: 0, endSeconds: 20 },
    ];
    const readChapters = (f: Fixture, id = f.editionId, cookie = f.cookie) =>
      f.app.inject({
        method: "GET",
        url: `/api/v1/audiobooks/${id}/chapters`,
        headers: { cookie },
      });
    const putChapters = (
      f: Fixture,
      chapters: ReturnType<typeof chapterDraft>,
      expectedRevision?: string,
      id = f.editionId,
      cookie = f.cookie
    ) =>
      f.app.inject({
        method: "PUT",
        url: `/api/v1/audiobooks/${id}/chapters`,
        headers: { cookie },
        payload: { chapters, ...(expectedRevision === undefined ? {} : { expectedRevision }) },
      });
    const chapterRevision = (review: { revision?: string }) => {
      expect(review.revision).toMatch(/^[a-f0-9]{64}$/);
      return review.revision!;
    };
    async function seedChapters(f: Fixture, id = f.editionId) {
      await f.db
        .updateTable("audiobook_editions")
        .set({ total_duration_seconds: 60 })
        .where("identity_id", "=", id)
        .execute();
      await f.repo.setChapters(id, [
        {
          idx: 0,
          title: "Original reviewed chapter",
          startSeconds: 0,
          endSeconds: 20,
          source: "provider",
          locked: false,
          provenance: "synthetic:reviewed",
        },
      ]);
    }

    it("chapter CAS exposes an exact Edition timeline revision without changing rows", async () => {
      const f = await fixture();
      try {
        await seedChapters(f);
        const before = await f.graph();
        const read = await readChapters(f);
        expect(read.statusCode).toBe(200);
        expect(read.json()).toMatchObject({
          editionId: f.editionId,
          totalDurationSeconds: 60,
          chapters: await f.repo.getChapters(f.editionId),
          revision: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
        expect((await readChapters(f)).json()).toEqual(read.json());
        expect(await f.graph()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("chapter CAS rejects a stale two-admin save after a genuine grant-one interleaving", async () => {
      const f = await fixture();
      const authorize = f.runtime.audiobookImports.authorizeMetadata;
      let release!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const atGrant = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let pending: ReturnType<typeof putChapters> | undefined;
      try {
        await seedChapters(f);
        await createUser(f.db, {
          username: "second-admin",
          password: "correct-horse-battery",
          role: "admin",
        });
        const login = await f.app.inject({
          method: "POST",
          url: "/api/v1/auth/login",
          payload: { username: "second-admin", password: "correct-horse-battery" },
        });
        expect(login.statusCode).toBe(200);
        const secondCookie = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;
        expect(secondCookie).not.toBe(f.cookie);
        const firstSession = await f.app.inject({
          method: "GET",
          url: "/api/v1/auth/session",
          headers: { cookie: f.cookie },
        });
        expect(firstSession.statusCode).toBe(200);
        expect(firstSession.json().user.role).toBe("admin");
        expect(login.json().user.role).toBe("admin");
        expect(login.json().user.id).not.toBe(firstSession.json().user.id);
        const firstReview = await readChapters(f);
        const secondReview = await readChapters(f, f.editionId, secondCookie);
        expect(firstReview.statusCode).toBe(200);
        expect(secondReview.json()).toEqual(firstReview.json());
        let holdNext = true;
        let grants = 0;
        f.runtime.audiobookImports.authorizeMetadata = async (trx) => {
          const capability = await authorize(trx);
          expect(capability).not.toBeNull();
          grants++;
          if (!trx && holdNext) {
            holdNext = false;
            entered();
            await blocked;
          }
          return capability;
        };
        pending = putChapters(
          f,
          chapterDraft("First admin stale draft"),
          chapterRevision(firstReview.json())
        );
        await atGrant;
        const winner = await putChapters(
          f,
          chapterDraft("Second admin current correction"),
          chapterRevision(secondReview.json()),
          f.editionId,
          secondCookie
        );
        expect(winner.statusCode).toBe(200);
        const winnerGraph = await f.graph();
        const winnerReview = await readChapters(f);
        expect(winnerReview.json().chapters[0].title).toBe("Second admin current correction");
        release();
        const stale = await pending;
        expect(stale.statusCode).toBe(409);
        expect(grants).toBeGreaterThanOrEqual(4);
        expect(await f.graph()).toEqual(winnerGraph);
        expect((await readChapters(f)).json()).toEqual(winnerReview.json());
      } finally {
        release();
        try {
          await pending;
        } finally {
          f.runtime.audiobookImports.authorizeMetadata = authorize;
          await f.close();
        }
      }
    });

    it.each(["chapter", "source", "lock", "provenance", "duration"] as const)(
      "chapter CAS holds stale %s evidence without overwriting or changing media",
      async (field) => {
        const f = await fixture();
        try {
          await seedChapters(f);
          const review = (await readChapters(f)).json();
          if (field === "duration") {
            await f.db
              .updateTable("audiobook_editions")
              .set({ total_duration_seconds: 30 })
              .where("identity_id", "=", f.editionId)
              .execute();
          } else {
            const change =
              field === "chapter"
                ? { title: "New current title" }
                : field === "source"
                  ? { source: "embedded" as const }
                  : field === "lock"
                    ? { locked: 1 }
                    : { provenance: "synthetic:new-provenance" };
            await f.db
              .updateTable("audiobook_chapters")
              .set(change)
              .where("edition_identity_id", "=", f.editionId)
              .execute();
          }
          const before = await f.graph();
          const current = await readChapters(f);
          expect((await putChapters(f, chapterDraft(), chapterRevision(review))).statusCode).toBe(
            409
          );
          expect(await f.graph()).toEqual(before);
          expect((await readChapters(f)).json()).toEqual(current.json());
        } finally {
          await f.close();
        }
      }
    );

    it("chapter CAS clears the exact reviewed list and rejects reuse of its old revision", async () => {
      const f = await fixture();
      try {
        await seedChapters(f);
        const review = (await readChapters(f)).json();
        const cleared = await putChapters(f, [], chapterRevision(review));
        expect(cleared.statusCode).toBe(200);
        expect(cleared.json()).toMatchObject({ chapters: [], locked: true });
        expect(await f.repo.getChapters(f.editionId)).toEqual([]);
        const before = await f.graph();
        expect((await putChapters(f, chapterDraft(), chapterRevision(review))).statusCode).toBe(
          409
        );
        expect(await f.graph()).toEqual(before);
        const fresh = (await readChapters(f)).json();
        expect((await putChapters(f, [], chapterRevision(fresh))).statusCode).toBe(200);
      } finally {
        await f.close();
      }
    });

    it("chapter CAS binds the revision to one Edition while preserving its sibling", async () => {
      const f = await fixture();
      try {
        await seedChapters(f);
        await seedChapters(f, f.siblingId);
        const review = (await readChapters(f)).json();
        const before = await f.graph();
        expect(
          (await putChapters(f, chapterDraft(), chapterRevision(review), f.siblingId)).statusCode
        ).toBe(409);
        expect(await f.graph()).toEqual(before);
        const sibling = await f.repo.getChapters(f.siblingId);
        expect((await putChapters(f, chapterDraft(), chapterRevision(review))).statusCode).toBe(
          200
        );
        expect(await f.repo.getChapters(f.siblingId)).toEqual(sibling);
      } finally {
        await f.close();
      }
    });

    it.each(["chapter", "source", "lock", "provenance", "duration"] as const)(
      "chapter CAS rolls back persisted %s drift after genuine final grant three",
      async (field) => {
        const f = await fixture();
        const authorize = f.runtime.audiobookImports.authorizeMetadata;
        try {
          await seedChapters(f);
          const review = (await readChapters(f)).json();
          const before = await f.graph();
          const edition = await f.repo.getEditionRow(f.editionId);
          let grants = 0;
          f.runtime.audiobookImports.authorizeMetadata = async (trx) => {
            const capability = await authorize(trx);
            expect(capability).not.toBeNull();
            if (++grants === 3) {
              if (!trx?.isTransaction) throw new Error("expected final writer transaction");
              if (field === "duration") {
                await trx
                  .updateTable("audiobook_editions")
                  .set({ total_duration_seconds: 30 })
                  .where("identity_id", "=", f.editionId)
                  .execute();
              } else {
                const change =
                  field === "chapter"
                    ? { title: "Changed after final grant" }
                    : field === "source"
                      ? { source: "provider" as const }
                      : field === "lock"
                        ? { locked: 0 }
                        : { provenance: "synthetic:late-provenance" };
                await trx
                  .updateTable("audiobook_chapters")
                  .set(change)
                  .where("edition_identity_id", "=", f.editionId)
                  .execute();
              }
            }
            return capability;
          };
          const result = await putChapters(f, chapterDraft(), chapterRevision(review));
          expect(result.statusCode).toBe(409);
          expect(grants).toBe(3);
          expect(await f.graph()).toEqual(before);
          expect(await f.repo.getEditionRow(f.editionId)).toEqual(edition);
          expect((await readChapters(f)).json()).toEqual(review);
        } finally {
          f.runtime.audiobookImports.authorizeMetadata = authorize;
          await f.close();
        }
      }
    );

    it("chapter CAS retains the legacy unconditional PUT when no revision is supplied", async () => {
      const f = await fixture();
      try {
        await seedChapters(f);
        await f.db
          .updateTable("audiobook_chapters")
          .set({ title: "Newer existing correction" })
          .where("edition_identity_id", "=", f.editionId)
          .execute();
        const result = await putChapters(f, chapterDraft("Explicit legacy replacement"));
        expect(result.statusCode).toBe(200);
        expect(result.json()).toMatchObject({
          locked: true,
          chapters: [{ title: "Explicit legacy replacement", source: "manual", locked: true }],
        });
      } finally {
        await f.close();
      }
    });

    it("chapter CAS rejects malformed optional revisions without falling back to a legacy save", async () => {
      const f = await fixture();
      try {
        await seedChapters(f);
        const before = await f.graph();
        for (const expectedRevision of [null, "", "A".repeat(64), "a".repeat(63), 123, {}]) {
          const result = await f.app.inject({
            method: "PUT",
            url: `/api/v1/audiobooks/${f.editionId}/chapters`,
            headers: { cookie: f.cookie },
            payload: { chapters: chapterDraft(), expectedRevision },
          });
          expect(result.statusCode).toBe(400);
          expect(await f.graph()).toEqual(before);
        }
      } finally {
        await f.close();
      }
    });

    it("chapter CAS holds a wrong canonical Edition kind for reads and guarded saves", async () => {
      const f = await fixture();
      try {
        await seedChapters(f);
        const review = (await readChapters(f)).json();
        await f.db
          .updateTable("media_identities")
          .set({ kind: "movie" })
          .where("id", "=", f.editionId)
          .execute();
        const before = await f.graph();
        expect((await readChapters(f)).statusCode).toBe(409);
        expect((await putChapters(f, chapterDraft(), chapterRevision(review))).statusCode).toBe(
          409
        );
        expect(await f.graph()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it.each(["title", "provenance"] as const)(
      "chapter CAS holds an oversized %s without exposing or rewriting it",
      async (field) => {
        const f = await fixture();
        try {
          await seedChapters(f);
          const review = (await readChapters(f)).json();
          const value = "x".repeat(4097);
          await f.db
            .updateTable("audiobook_chapters")
            .set(field === "title" ? { title: value } : { provenance: value })
            .where("edition_identity_id", "=", f.editionId)
            .execute();
          const before = await f.graph();
          const read = await readChapters(f);
          expect(read.statusCode).toBe(409);
          expect(read.body).not.toContain(value);
          expect((await putChapters(f, chapterDraft(), chapterRevision(review))).statusCode).toBe(
            409
          );
          expect(await f.graph()).toEqual(before);
        } finally {
          await f.close();
        }
      }
    );

    if (dialect.name === "sqlite") {
      it.each(["title", "provenance"] as const)(
        "chapter CAS holds binary %s evidence instead of returning a JSON Buffer",
        async (field) => {
          const f = await fixture();
          try {
            await seedChapters(f);
            const review = (await readChapters(f)).json();
            const value = sql<string>`cast('binary chapter witness' as blob)`;
            await f.db
              .updateTable("audiobook_chapters")
              .set(field === "title" ? { title: value } : { provenance: value })
              .where("edition_identity_id", "=", f.editionId)
              .execute();
            const before = await f.graph();
            const read = await readChapters(f);
            expect(read.statusCode).toBe(409);
            expect(read.body).not.toContain('"Buffer"');
            expect((await putChapters(f, chapterDraft(), chapterRevision(review))).statusCode).toBe(
              409
            );
            expect(await f.graph()).toEqual(before);
          } finally {
            await f.close();
          }
        }
      );
    }

    it.each(["members", "bytes"] as const)(
      "chapter CAS holds the bounded %s overflow before any guarded replacement",
      async (budget) => {
        const f = await fixture();
        try {
          await seedChapters(f);
          const review = (await readChapters(f)).json();
          await f.db
            .deleteFrom("audiobook_chapters")
            .where("edition_identity_id", "=", f.editionId)
            .execute();
          const count = budget === "members" ? 10_001 : 520;
          for (let offset = 0; offset < count; offset += 250) {
            const rows = Array.from({ length: Math.min(250, count - offset) }, (_, index) => ({
              id: randomUUID(),
              edition_identity_id: f.editionId,
              idx: offset + index,
              title: budget === "bytes" ? "x".repeat(4096) : "Chapter",
              start_seconds: 0,
              end_seconds: 20,
              source: "provider" as const,
              locked: 0,
              provenance: budget === "bytes" ? "y".repeat(4096) : "synthetic:bounded",
            }));
            await f.db.insertInto("audiobook_chapters").values(rows).execute();
          }
          const before = await f.graph();
          expect((await readChapters(f)).statusCode).toBe(409);
          expect((await putChapters(f, chapterDraft(), chapterRevision(review))).statusCode).toBe(
            409
          );
          expect(await f.graph()).toEqual(before);
        } finally {
          await f.close();
        }
      }
    );

    it("rejects a stale chapter end after duration becomes known without changing chapters or media", async () => {
      const f = await fixture();
      try {
        const chapters = [{ idx: 0, title: "Reviewed draft", startSeconds: 10, endSeconds: 50 }];
        const putChapters = () =>
          f.app.inject({
            method: "PUT",
            url: `/api/v1/audiobooks/${f.editionId}/chapters`,
            headers: { cookie: f.cookie },
            payload: { chapters },
          });
        const edition = await f.repo.getEditionRow(f.editionId);
        expect(edition!.total_duration_seconds).toBeNull();
        await f.repo.setChapters(f.editionId, [
          {
            idx: 0,
            title: "Retained provider chapter",
            startSeconds: 0,
            endSeconds: null,
            source: "provider",
            locked: false,
            provenance: "synthetic:provider",
          },
        ]);
        await f.db
          .updateTable("audiobook_editions")
          .set({ total_duration_seconds: 20 })
          .where("identity_id", "=", f.editionId)
          .execute();
        const before = await f.graph();
        const saved = await putChapters();
        expect(saved.statusCode).toBe(400);
        expect(saved.json().message).toContain("beyond-timeline");
        expect(await f.graph()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("rolls back chapters and duration drift after the last genuine authorization", async () => {
      const f = await fixture();
      try {
        await f.repo.setChapters(f.editionId, [
          {
            idx: 0,
            title: "Retained manual chapter",
            startSeconds: 0,
            endSeconds: null,
            source: "manual",
            locked: true,
            provenance: "synthetic:manual",
          },
        ]);
        const before = await f.graph();
        const edition = await f.repo.getEditionRow(f.editionId);
        const authorize = f.runtime.audiobookImports.authorizeMetadata;
        let calls = 0;
        f.runtime.audiobookImports.authorizeMetadata = async (trx) => {
          const grant = await authorize(trx);
          if (++calls === 3) {
            if (!trx) throw new Error("expected final transaction authorization");
            await trx
              .updateTable("audiobook_editions")
              .set({ total_duration_seconds: 20 })
              .where("identity_id", "=", f.editionId)
              .execute();
          }
          return grant;
        };
        const saved = await f.app.inject({
          method: "PUT",
          url: `/api/v1/audiobooks/${f.editionId}/chapters`,
          headers: { cookie: f.cookie },
          payload: {
            chapters: [{ idx: 0, title: "Stale draft", startSeconds: 10, endSeconds: 50 }],
          },
        });
        expect(saved.statusCode).toBe(400);
        expect(calls).toBe(3);
        expect(await f.graph()).toEqual(before);
        expect(await f.repo.getEditionRow(f.editionId)).toEqual(edition);
      } finally {
        await f.close();
      }
    });

    it.each([20, 21, null])(
      "saves an in-range or open chapter end %s with a manual lock only",
      async (endSeconds) => {
        const f = await fixture();
        try {
          await f.db
            .updateTable("audiobook_editions")
            .set({ total_duration_seconds: 20 })
            .where("identity_id", "=", f.editionId)
            .execute();
          const before = await f.graph();
          const saved = await f.app.inject({
            method: "PUT",
            url: `/api/v1/audiobooks/${f.editionId}/chapters`,
            headers: { cookie: f.cookie },
            payload: { chapters: [{ idx: 0, title: "Valid draft", startSeconds: 10, endSeconds }] },
          });
          expect(saved.statusCode).toBe(200);
          expect(saved.json()).toMatchObject({
            locked: true,
            chapters: [{ endSeconds, source: "manual", locked: true }],
          });
          const chapters = await f.repo.getChapters(f.editionId);
          expect(chapters).toMatchObject([
            { endSeconds, source: "manual", locked: true, provenance: "api:manual" },
          ]);
          const after = await f.graph();
          expect({ ...after, chapters: before.chapters }).toEqual(before);
        } finally {
          await f.close();
        }
      }
    );

    it("reviews and edits only the current publisher with a manual lock and no media effects", async () => {
      const f = await fixture();
      try {
        const before = await f.graph();
        const sibling = await f.repo.getEditionRow(f.siblingId);
        const read = await f.get();
        expect(read.statusCode).toBe(200);
        const current = read.json();
        expect(current).toMatchObject({
          editionId: f.editionId,
          workIdentityId: f.workId,
          publisher: "Original publisher",
          locked: false,
        });
        expect(current.revision).toMatch(/^[a-f0-9]{64}$/);
        const saved = await f.put(current.revision, "  Revised publisher  ");
        expect(saved.statusCode).toBe(200);
        expect(saved.json()).toMatchObject({ publisher: "Revised publisher", locked: true });
        expect(JSON.parse((await f.repo.getEditionRow(f.editionId))!.manual_locks)).toEqual([
          "narrators",
          "publisher",
        ]);
        expect(await f.repo.getEditionRow(f.siblingId)).toEqual(sibling);
        expect(await f.graph()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("explicitly clears and locks the field; repeated current intent changes no rows", async () => {
      const f = await fixture();
      try {
        const current = (await f.get()).json();
        expect((await f.put(current.revision, null)).statusCode).toBe(200);
        const cleared = (await f.get()).json();
        expect(cleared).toMatchObject({ publisher: null, locked: true });
        const row = await f.repo.getEditionRow(f.editionId);
        expect((await f.put(cleared.revision, null)).statusCode).toBe(200);
        expect(await f.repo.getEditionRow(f.editionId)).toEqual(row);
      } finally {
        await f.close();
      }
    });

    it("rejects invalid and omitted publisher values without changing the Edition", async () => {
      const f = await fixture();
      try {
        const current = (await f.get()).json();
        const before = await f.repo.getEditionRow(f.editionId);
        for (const value of ["", "   ", "bad\nname", "x".repeat(301), 123, {}, undefined]) {
          expect((await f.put(current.revision, value)).statusCode).toBe(400);
          expect(await f.repo.getEditionRow(f.editionId)).toEqual(before);
        }
      } finally {
        await f.close();
      }
    });

    it("rejects stale current publisher and lock evidence rather than overwriting", async () => {
      const f = await fixture();
      try {
        const current = (await f.get()).json();
        await f.repo.setManualLocks(f.editionId, ["narrators", "language"]);
        const row = await f.repo.getEditionRow(f.editionId);
        expect((await f.put(current.revision, "New publisher")).statusCode).toBe(409);
        expect(await f.repo.getEditionRow(f.editionId)).toEqual(row);
      } finally {
        await f.close();
      }
    });

    it("rejects a changed parent or canonical Edition kind", async () => {
      const f = await fixture();
      try {
        const current = (await f.get()).json();
        await f.db
          .updateTable("media_identities")
          .set({ kind: "movie" })
          .where("id", "=", f.editionId)
          .execute();
        const row = await f.repo.getEditionRow(f.editionId);
        expect((await f.put(current.revision, "New publisher")).statusCode).toBe(409);
        expect(await f.repo.getEditionRow(f.editionId)).toEqual(row);
      } finally {
        await f.close();
      }
    });

    it("fails closed on corrupt lock evidence", async () => {
      const f = await fixture();
      try {
        for (const locks of [
          "not-json",
          "null",
          "{}",
          '["publisher","publisher"]',
          '["unknown"]',
        ]) {
          await f.db
            .updateTable("audiobook_editions")
            .set({ manual_locks: locks })
            .where("identity_id", "=", f.editionId)
            .execute();
          expect((await f.get()).statusCode).toBe(409);
        }
      } finally {
        await f.close();
      }
    });

    it("allows one winner when two saves race the same reviewed revision", async () => {
      const f = await fixture();
      try {
        const current = (await f.get()).json();
        const results = await Promise.all([
          f.put(current.revision, "First publisher"),
          f.put(current.revision, "Second publisher"),
        ]);
        expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
        expect(["First publisher", "Second publisher"]).toContain(
          (await f.repo.getEditionRow(f.editionId))!.publisher
        );
      } finally {
        await f.close();
      }
    });

    it("denies Observe and non-admin mutations without changing publisher or locks", async () => {
      const f = await fixture();
      try {
        const current = (await f.get()).json();
        const before = await f.repo.getEditionRow(f.editionId);
        await f.deny("1");
        expect((await f.put(current.revision, "New publisher")).statusCode).toBe(503);
        expect(await f.repo.getEditionRow(f.editionId)).toEqual(before);
        await f.deny("0");
        await f.db.updateTable("users").set({ role: "user" }).execute();
        expect((await f.put(current.revision, "New publisher")).statusCode).toBe(403);
        expect(await f.repo.getEditionRow(f.editionId)).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("rolls back publisher and lock when current authorization changes before commit", async () => {
      const f = await fixture();
      try {
        const current = (await f.get()).json();
        const before = await f.repo.getEditionRow(f.editionId);
        const authorize = f.runtime.authorizeDatabaseMutation;
        let calls = 0;
        f.runtime.authorizeDatabaseMutation = async (trx, op) => {
          if (++calls === 2)
            await trx
              .updateTable("app_settings")
              .set({ value: "1" })
              .where("key", "=", "runtime.denyAllSideEffects")
              .execute();
          return authorize(trx, op);
        };
        expect((await f.put(current.revision, "New publisher")).statusCode).toBe(403);
        expect(calls).toBeGreaterThanOrEqual(2);
        expect(await f.repo.getEditionRow(f.editionId)).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("rejects missing Edition identity instead of creating one", async () => {
      const f = await fixture();
      try {
        expect((await f.get(randomUUID())).statusCode).toBe(404);
      } finally {
        await f.close();
      }
    });

    it("preserves pending recovery bindings, including unknown states, and permits edits after completion", async () => {
      const f = await fixture();
      try {
        const current = (await f.get()).json();
        const planId = randomUUID();
        const now = nowIso();
        // Coherent historical SQL evidence; physical import/retirement is covered separately.
        const libraryRoot = path.resolve(tmpdir(), "synthetic-publisher-library");
        const targetPath = path.join(libraryRoot, "original.m4b");
        const plan: ImportPlan = {
          id: planId,
          correlationId: randomUUID(),
          captureTargetIdentity: true,
          files: [
            {
              sourcePath: path.join(libraryRoot, "incoming.m4b"),
              targetPath,
              sizeBytes: 1024,
              sourceQuickHash: "a".repeat(64),
              sourceContentSha256: "b".repeat(64),
              sourceDevice: "1",
              sourceInode: "10",
              sourceType: "file",
              targetDevice: "1",
              strategy: "copy",
              crossDevice: false,
              role: "media",
            },
          ],
          collisions: [],
          requiredBytes: 1024,
          targetVolumeRoot: libraryRoot,
          volumeReservations: [{ deviceId: "1", volumeRoot: libraryRoot, bytes: 1024 }],
          minFreeBytes: 0,
          preserveSource: true,
          permissions: { mode: null },
          warnings: [],
        };
        const steps = importOperationsForPlan(plan);
        const payload: AudiobookFulfillmentPayload = {
          version: 1,
          binding: await audiobookImportBinding(f.db, f.editionId),
          libraryRoot,
          targets: [
            {
              rootPath: libraryRoot,
              rootRealPath: libraryRoot,
              rootDeviceId: "1",
              rootInode: "1",
              relativePath: "original.m4b",
              targetPath,
            },
          ],
          parts: [{ target: targetPath, disc: 1, part: 1, title: null, durationSeconds: null }],
          chapters: [],
          kind: "single-file",
          container: "m4b",
          quality: null,
          isDefault: false,
          totalDurationSeconds: null,
        };
        await f.db
          .insertInto("import_plans")
          .values({
            id: planId,
            status: "completed",
            plan: JSON.stringify(plan),
            correlation_id: plan.correlationId,
            created_at: now,
            updated_at: now,
            completed_at: now,
            error: null,
            op_count: steps.length,
          })
          .execute();
        await f.db
          .insertInto("file_operations")
          .values(
            steps.map((step) => ({
              ...step,
              id: randomUUID(),
              state: "done" as const,
              attempt: 1,
              started_at: now,
              finished_at: now,
              expected:
                step.kind === "place"
                  ? JSON.stringify({
                      ...JSON.parse(step.expected),
                      targetReceipt: {
                        deviceId: "1",
                        inode: "11",
                        type: "file",
                        sizeBytes: 1024,
                        sha256: "b".repeat(64),
                      },
                    })
                  : step.expected,
            }))
          )
          .execute();
        await f.db
          .insertInto("audiobook_import_fulfillments")
          .values({
            plan_id: planId,
            edition_identity_id: f.editionId,
            payload: JSON.stringify(payload),
            status: "pending",
            representation_id: null,
            created_at: now,
            completed_at: null,
          })
          .execute();
        const before = await f.repo.getEditionRow(f.editionId);
        const intent = await f.db
          .selectFrom("audiobook_import_fulfillments")
          .selectAll()
          .where("plan_id", "=", planId)
          .executeTakeFirstOrThrow();
        expect((await f.put(current.revision, "New publisher")).statusCode).toBe(409);
        expect(await f.repo.getEditionRow(f.editionId)).toEqual(before);
        expect(
          await f.db
            .selectFrom("audiobook_import_fulfillments")
            .selectAll()
            .where("plan_id", "=", planId)
            .executeTakeFirstOrThrow()
        ).toEqual(intent);
        await f.db
          .updateTable("audiobook_import_fulfillments")
          .set({ status: "unknown" as "pending" })
          .where("plan_id", "=", planId)
          .execute();
        expect((await f.put(current.revision, "New publisher")).statusCode).toBe(409);
        const repId = await f.repo.createRepresentation({
          editionIdentityId: f.editionId,
          kind: "single-file",
          container: "m4b",
          source: "acquired",
        });
        await f.db
          .updateTable("audiobook_import_fulfillments")
          .set({ status: "completed" })
          .where("plan_id", "=", planId)
          .execute();
        expect((await f.put(current.revision, "New publisher")).statusCode).toBe(409);
        const wrongRepId = await f.repo.createRepresentation({
          editionIdentityId: f.siblingId,
          kind: "single-file",
          source: "acquired",
        });
        await f.db
          .updateTable("audiobook_import_fulfillments")
          .set({ representation_id: wrongRepId, completed_at: now })
          .where("plan_id", "=", planId)
          .execute();
        expect((await f.put(current.revision, "New publisher")).statusCode).toBe(409);
        await f.db
          .updateTable("audiobook_import_fulfillments")
          .set({ representation_id: repId, completed_at: "invalid" })
          .where("plan_id", "=", planId)
          .execute();
        expect((await f.put(current.revision, "New publisher")).statusCode).toBe(409);
        await f.db
          .updateTable("audiobook_import_fulfillments")
          .set({ completed_at: now })
          .where("plan_id", "=", planId)
          .execute();
        await f.db
          .updateTable("import_plans")
          .set({ status: "needs_review" })
          .where("id", "=", planId)
          .execute();
        expect((await f.put(current.revision, "New publisher")).statusCode).toBe(409);
        await f.db
          .updateTable("import_plans")
          .set({ status: "completed" })
          .where("id", "=", planId)
          .execute();
        await f.db
          .updateTable("audiobook_import_fulfillments")
          .set({ status: "completed", representation_id: repId, completed_at: now })
          .where("plan_id", "=", planId)
          .execute();
        expect((await f.put(current.revision, "New publisher")).statusCode).toBe(200);
      } finally {
        await f.close();
      }
    });

    it("refuses a same-shape save when publisher itself changed after review", async () => {
      const f = await fixture();
      try {
        const current = (await f.get()).json();
        await f.db
          .updateTable("audiobook_editions")
          .set({ publisher: "Changed externally" })
          .where("identity_id", "=", f.editionId)
          .execute();
        expect((await f.put(current.revision, "Reviewed publisher")).statusCode).toBe(409);
        expect((await f.repo.getEditionRow(f.editionId))!.publisher).toBe("Changed externally");
      } finally {
        await f.close();
      }
    });
  });
}
