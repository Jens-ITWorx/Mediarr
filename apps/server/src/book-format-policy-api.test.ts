import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import { sql } from "@mediarr/database";
import { BookRepository } from "@mediarr/domain";
import type { BookMonitoringService } from "@mediarr/books";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";

for (const dialect of await testDialects()) {
  describe(`Book format policy API [${dialect.name}]`, () => {
    async function fixture() {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-book-format-policy-"));
      const db = ctx.handle.db;
      await ensureDefaultPolicies(db);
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
      const cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
      const addProfile = async (id: string) => {
        await db
          .insertInto("quality_profiles")
          .values({
            id,
            name: `Synthetic book profile ${id}`,
            items: JSON.stringify(["WEBDL-1080p"]),
            quality_groups: null,
            cutoff: "WEBDL-1080p",
            upgrades_allowed: 1,
            min_format_score: 0,
            cutoff_format_score: null,
            format_scores: "{}",
            size_limits: "{}",
            created_at: "2026-10-04T00:00:00.000Z",
            updated_at: "2026-10-04T00:00:00.000Z",
          })
          .execute();
      };
      const snapshot = async () => ({
        identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
        authors: await db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
        works: await db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
        aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
        targets: await db
          .selectFrom("book_format_targets")
          .selectAll()
          .orderBy("work_identity_id")
          .orderBy("format")
          .execute(),
        jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
      });
      const request = (method: "GET" | "POST" | "PUT", url: string, body?: unknown) =>
        app.inject({
          method,
          url: `/api/v1${url}`,
          headers: { cookie },
          ...(body !== undefined ? { payload: body as object } : {}),
        });
      const createWork = async () => {
        const books = new BookRepository(db);
        const authorId = await books.createAuthor({ name: "Format Policy Author" });
        const workId = await books.addWork(authorId, { title: "Format Policy Work" });
        await runtime.bookMonitoring.setTargets(workId, [
          { format: "epub", qualityProfileId: "book-quality-a" },
          { format: "pdf" },
        ] as Parameters<BookMonitoringService["setTargets"]>[1]);
        return { authorId, workId };
      };
      return {
        app,
        db,
        runtime,
        cookie,
        addProfile,
        snapshot,
        request,
        createWork,
        async close() {
          await runtime.stop();
          await app.close();
          await ctx.cleanup();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    }

    function replacementPayload(
      targets: Awaited<ReturnType<BookMonitoringService["targetsFor"]>>,
      selectedProfile: string | null
    ) {
      const expectedTargets = targets.map((target) => ({
        id: target.id,
        format: target.format,
        editionId: target.editionId,
        requirement: target.requirement,
        monitored: target.monitored,
        qualityProfileId: target.qualityProfileId,
      }));
      const formats = targets.map((target) => ({
        format: target.format,
        editionId: target.editionId,
        requirement: target.requirement,
        monitored: target.monitored,
        qualityProfileId: target.format === "epub" ? selectedProfile : target.qualityProfileId,
      }));
      return { expectedTargets, formats };
    }

    it("refuses a malformed explicitly selected policy before committing Add", async () => {
      const f = await fixture();
      try {
        await f.addProfile("malformed-book-quality");
        await f.db
          .updateTable("quality_profiles")
          .set({ items: "not-json" })
          .where("id", "=", "malformed-book-quality")
          .execute();
        const before = await f.snapshot();
        const response = await f.request("POST", "/books", {
          olid: "OL7654321W",
          title: "Malformed Policy Book",
          author: "Malformed Author",
          formats: [{ format: "epub", qualityProfileId: "malformed-book-quality" }],
        });
        expect(response.statusCode, response.body).toBe(409);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it.each(["malformed", "missing-delay"])(
      "refuses %s explicit profile configuration before format replacement",
      async (cause) => {
        const f = await fixture();
        try {
          await f.addProfile("book-quality-a");
          await f.addProfile("book-quality-b");
          const { workId } = await f.createWork();
          if (cause === "malformed")
            await f.db
              .updateTable("quality_profiles")
              .set({ format_scores: "[]" })
              .where("id", "=", "book-quality-b")
              .execute();
          else await f.db.deleteFrom("delay_profiles").execute();
          const before = await f.snapshot();
          const response = await f.request(
            "PUT",
            `/books/works/${workId}/formats`,
            replacementPayload(await f.runtime.bookMonitoring.targetsFor(workId), "book-quality-b")
          );
          expect(response.statusCode, response.body).toBe(409);
          expect(await f.snapshot()).toEqual(before);
        } finally {
          await f.close();
        }
      }
    );

    it("defaults omitted Add assignments to inheritance and preserves stored choices on provider replay", async () => {
      const f = await fixture();
      try {
        await f.addProfile("book-quality-a");
        await f.addProfile("book-quality-b");
        const added = await f.request("POST", "/books", {
          olid: "OL-FORMAT-POLICY-1W",
          title: "Synthetic format policy book",
          author: "Format Policy Author",
          formats: [
            { format: "epub", requirement: "required" },
            { format: "pdf", requirement: "optional", qualityProfileId: "book-quality-a" },
          ],
        });
        expect(added.statusCode, added.body).toBe(201);
        const workId = added.json<{ workId: string }>().workId;
        const beforeReplay = await f.db
          .selectFrom("book_format_targets")
          .selectAll()
          .where("work_identity_id", "=", workId)
          .orderBy("format")
          .execute();
        expect(beforeReplay.map((target) => [target.format, target.quality_profile_id])).toEqual([
          ["epub", null],
          ["pdf", "book-quality-a"],
        ]);

        const replay = await f.request("POST", "/books", {
          olid: "OL-FORMAT-POLICY-1W",
          title: "Provider title changed",
          author: "Format Policy Author",
          formats: [{ format: "pdf", requirement: "required", qualityProfileId: "book-quality-b" }],
        });
        expect(replay.statusCode, replay.body).toBe(200);
        expect(replay.json()).toEqual({ workId, existed: true });
        expect(
          await f.db
            .selectFrom("book_format_targets")
            .selectAll()
            .where("work_identity_id", "=", workId)
            .orderBy("format")
            .execute()
        ).toEqual(beforeReplay);
      } finally {
        await f.close();
      }
    });

    it("requires explicit nullable profile fields, persists changes, and detects stale profile-only edits", async () => {
      const f = await fixture();
      try {
        await f.addProfile("book-quality-a");
        await f.addProfile("book-quality-b");
        const { workId } = await f.createWork();
        const original = await f.runtime.bookMonitoring.targetsFor(workId);
        const first = await f.request(
          "PUT",
          `/books/works/${workId}/formats`,
          replacementPayload(original, "book-quality-b")
        );
        expect(first.statusCode, first.body).toBe(200);
        expect(
          first
            .json<{ formats: { format: string; qualityProfileId: string | null }[] }>()
            .formats.map(({ format, qualityProfileId }) => [format, qualityProfileId])
        ).toEqual([
          ["epub", "book-quality-b"],
          ["pdf", null],
        ]);

        const afterFirst = await f.snapshot();
        const stale = await f.request(
          "PUT",
          `/books/works/${workId}/formats`,
          replacementPayload(original, "book-quality-a")
        );
        expect(stale.statusCode, stale.body).toBe(409);
        expect(await f.snapshot()).toEqual(afterFirst);
      } finally {
        await f.close();
      }
    });

    it("rejects legacy omission and unavailable profile assignments without partial writes", async () => {
      const f = await fixture();
      try {
        await f.addProfile("book-quality-a");
        const { workId } = await f.createWork();
        const targets = await f.runtime.bookMonitoring.targetsFor(workId);
        const valid = replacementPayload(targets, "book-quality-a");
        const before = await f.snapshot();
        const omittedExpected = await f.request("PUT", `/books/works/${workId}/formats`, {
          ...valid,
          expectedTargets: valid.expectedTargets.map(
            ({ qualityProfileId: _ignored, ...row }) => row
          ),
        });
        expect(omittedExpected.statusCode, omittedExpected.body).toBe(400);
        expect(await f.snapshot()).toEqual(before);
        const omittedSubmitted = await f.request("PUT", `/books/works/${workId}/formats`, {
          ...valid,
          formats: valid.formats.map(({ qualityProfileId: _ignored, ...row }) => row),
        });
        expect(omittedSubmitted.statusCode, omittedSubmitted.body).toBe(400);
        expect(await f.snapshot()).toEqual(before);

        const unavailable = await f.request("PUT", `/books/works/${workId}/formats`, {
          ...valid,
          formats: valid.formats.map((row) =>
            row.format === "epub" ? { ...row, qualityProfileId: "missing-book-profile" } : row
          ),
        });
        expect(unavailable.statusCode, unavailable.body).toBe(409);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("requires the exact configured target for manual search and records its identity in the job", async () => {
      const f = await fixture();
      try {
        await f.addProfile("book-quality-a");
        const { workId } = await f.createWork();
        const books = new BookRepository(f.db);
        const pinnedEditionId = await books.addEdition(workId, {
          kind: "ebook",
          isbn: "9780306406157",
        });
        const otherEditionId = await books.addEdition(workId, {
          kind: "ebook",
          isbn: "9780765326355",
        });
        const targets = await f.runtime.bookMonitoring.setTargets(workId, [
          { format: "epub", qualityProfileId: "book-quality-a" },
          { format: "pdf", editionId: pinnedEditionId },
        ]);
        const epub = targets.find((target) => target.format === "epub")!;
        const pdf = targets.find((target) => target.format === "pdf")!;
        const beforeRejectedRequests = await f.db
          .selectFrom("jobs")
          .selectAll()
          .orderBy("id")
          .execute();

        const missingTarget = await f.request("POST", `/books/works/${workId}/search`, {
          format: "epub",
        });
        expect(missingTarget.statusCode, missingTarget.body).toBe(409);
        expect(await f.db.selectFrom("jobs").selectAll().orderBy("id").execute()).toEqual(
          beforeRejectedRequests
        );

        const queued = await f.request("POST", `/books/works/${workId}/search`, {
          format: "epub",
          targetId: epub.id,
        });
        expect(queued.statusCode, queued.body).toBe(202);
        const job = await f.db
          .selectFrom("jobs")
          .select("payload")
          .where("id", "=", queued.json<{ jobId: string }>().jobId)
          .executeTakeFirstOrThrow();
        expect(JSON.parse(job.payload)).toEqual({
          resourceRef: `book-work:${workId}`,
          format: "epub",
          targetId: epub.id,
        });

        const beforeOtherRejectedRequests = await f.db
          .selectFrom("jobs")
          .selectAll()
          .orderBy("id")
          .execute();
        const wrongPin = await f.request("POST", `/books/works/${workId}/search`, {
          format: "pdf",
          targetId: pdf.id,
          editionId: otherEditionId,
        });
        expect(wrongPin.statusCode, wrongPin.body).toBe(409);
        const missingId = await f.request("POST", `/books/works/${workId}/search`, {
          format: "pdf",
          targetId: randomUUID(),
          editionId: pinnedEditionId,
        });
        expect(missingId.statusCode, missingId.body).toBe(409);
        expect(await f.db.selectFrom("jobs").selectAll().orderBy("id").execute()).toEqual(
          beforeOtherRejectedRequests
        );

        const adHoc = await f.request("POST", `/books/works/${workId}/search`, {
          format: "mobi",
        });
        expect(adHoc.statusCode, adHoc.body).toBe(202);
        const adHocJob = await f.db
          .selectFrom("jobs")
          .select("payload")
          .where("id", "=", adHoc.json<{ jobId: string }>().jobId)
          .executeTakeFirstOrThrow();
        expect(JSON.parse(adHocJob.payload)).toEqual({
          resourceRef: `book-work:${workId}`,
          format: "mobi",
          targetId: null,
        });
      } finally {
        await f.close();
      }
    });

    it("reports the actual Book target assignment in quality-profile references", async () => {
      const f = await fixture();
      try {
        await f.addProfile("book-quality-a");
        const selectedProfileId = randomUUID();
        await f.addProfile(selectedProfileId);
        const { workId } = await f.createWork();
        await f.runtime.bookMonitoring.setTargets(workId, [
          { format: "epub", qualityProfileId: selectedProfileId },
          { format: "pdf", qualityProfileId: null },
        ]);
        const before = await f.snapshot();

        const references = await f.request(
          "GET",
          `/policy/profiles/${selectedProfileId}/references`
        );
        expect(references.statusCode, references.body).toBe(200);
        expect(references.json().counts.book_format_targets).toBe(1);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("refuses search job admission when the coordinated ISBN guard is unavailable", async () => {
      const f = await fixture();
      try {
        await f.addProfile("book-quality-a");
        const { workId } = await f.createWork();
        const target = (await f.runtime.bookMonitoring.targetsFor(workId))[0]!;
        await f.db.deleteFrom("book_isbn_write_guard").execute();
        const before = await f.snapshot();
        const result = await f.request("POST", `/books/works/${workId}/search`, {
          format: target.format,
          targetId: target.id,
        });
        expect(result.statusCode, result.body).toBe(409);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("rolls back the queued search and ISBN when intent changes during durable admission", async () => {
      const f = await fixture();
      try {
        await f.addProfile("book-quality-a");
        const { workId } = await f.createWork();
        const editionId = await new BookRepository(f.db).addEdition(workId, {
          kind: "ebook",
          isbn: "9780306406157",
        });
        const [target] = await f.runtime.bookMonitoring.setTargets(workId, [
          { format: "epub", editionId },
        ]);
        if (dialect.name === "sqlite") {
          await sql
            .raw(
              `create trigger isbn_search_drift after insert on jobs
            when NEW.type = 'books.acquire' begin
              update book_editions set isbn = '9780765326355' where id = '${editionId}';
            end`
            )
            .execute(f.db);
        } else {
          await sql
            .raw(
              `create function isbn_search_drift() returns trigger language plpgsql as $$
            begin if NEW.type = 'books.acquire' then
              update book_editions set isbn = '9780765326355' where id = '${editionId}';
            end if; return NEW; end $$`
            )
            .execute(f.db);
          await sql
            .raw(
              `create trigger isbn_search_drift after insert on jobs
            for each row execute function isbn_search_drift()`
            )
            .execute(f.db);
        }
        const before = await f.snapshot();
        const result = await f.request("POST", `/books/works/${workId}/search`, {
          format: "epub",
          targetId: target!.id,
          editionId,
        });
        expect(result.statusCode, result.body).toBe(409);
        expect(await f.snapshot()).toEqual(before);
        expect(
          (
            await f.db
              .selectFrom("book_editions")
              .select("isbn")
              .where("id", "=", editionId)
              .executeTakeFirstOrThrow()
          ).isbn
        ).toBe("9780306406157");
      } finally {
        await f.close();
      }
    });

    it("keeps replacement behind admin and Observe-mode authorization", async () => {
      const f = await fixture();
      try {
        await f.addProfile("book-quality-a");
        const { workId } = await f.createWork();
        const payload = replacementPayload(
          await f.runtime.bookMonitoring.targetsFor(workId),
          "book-quality-a"
        );
        const before = await f.snapshot();

        await f.db
          .updateTable("users")
          .set({ role: "user" })
          .where("username", "=", "admin")
          .execute();
        const viewer = await f.request("PUT", `/books/works/${workId}/formats`, payload);
        expect(viewer.statusCode, viewer.body).toBe(403);
        expect(await f.snapshot()).toEqual(before);

        await f.db
          .updateTable("users")
          .set({ role: "admin" })
          .where("username", "=", "admin")
          .execute();
        const enabled = await f.request("PUT", "/operations/observe", { enabled: true });
        expect(enabled.statusCode, enabled.body).toBe(200);
        const observe = await f.request("PUT", `/books/works/${workId}/formats`, payload);
        expect(observe.statusCode, observe.body).toBe(503);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });
  });
}
