import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, statSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { listWanted } from "./services/wanted.js";
import { AudiobookPartGapReconciliationService } from "./services/audiobookPartGapReconciliation.js";

for (const dialect of await testDialects()) {
  describe(`Audiobook edition monitoring [${dialect.name}]`, () => {
    async function fixture() {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-audiobook-monitoring-"));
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
      const author = await repo.findOrCreateAuthor({ name: "Monitoring Author" });
      const work = await repo.findOrCreateWork(author, { title: "Monitoring Work" });
      const edition = await repo.createEdition({
        workIdentityId: work,
        narrators: ["First Narrator"],
        expectedPartCount: 1,
      });
      const sibling = await repo.createEdition({
        workIdentityId: work,
        narrators: ["Other Narrator"],
      });
      const representation = await repo.createRepresentation({
        editionIdentityId: edition,
        kind: "single-file",
        container: "m4b",
        source: "acquired",
        isDefault: true,
      });
      await repo.setRepresentationStatus(representation, "filled", { partCount: 1 });
      const asset = randomUUID();
      const now = nowIso();
      await db
        .insertInto("file_assets")
        .values({
          id: asset,
          path: path.join(dir, "missing.m4b"),
          size_bytes: 6,
          mtime: null,
          media_info: null,
          discovered_at: now,
          verified_at: null,
          missing_since: now,
          created_at: now,
          updated_at: now,
          device_id: String(statSync(dir).dev),
          inode: null,
          link_count: null,
          quick_hash: null,
          import_quality: null,
          post_processing_until: null,
        })
        .execute();
      const part = await repo.addPart({
        representationId: representation,
        part: 1,
        status: "present",
        fileAssetId: asset,
      });
      const sentinel = path.join(dir, "untouched-fixture.bin");
      writeFileSync(sentinel, "keep fixture bytes");
      await runtime.engine.enqueue(
        "audiobooks.import",
        { editionId: edition, sourceFiles: [] },
        { idempotencyKey: "monitoring-prior-job" }
      );
      const snapshot = async () => ({
        editions: await db
          .selectFrom("audiobook_editions")
          .selectAll()
          .orderBy("identity_id")
          .execute(),
        works: await db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
        authors: await db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
        representations: await db
          .selectFrom("audiobook_representations")
          .selectAll()
          .orderBy("id")
          .execute(),
        parts: await db.selectFrom("audiobook_parts").selectAll().orderBy("id").execute(),
        files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
        claims: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
        jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
        bytes: readFileSync(sentinel).toString("hex"),
      });
      const put = (payload: Record<string, unknown>, id = edition) =>
        app.inject({
          method: "PUT",
          url: `/api/v1/audiobooks/${id}/monitoring`,
          headers: { cookie },
          payload,
        });
      const get = () =>
        app.inject({ method: "GET", url: `/api/v1/audiobooks/${edition}`, headers: { cookie } });
      const wanted = async () =>
        (await listWanted(db, { state: "missing", domain: "audiobook" })).items;
      return {
        app,
        db,
        edition,
        sibling,
        author,
        work,
        part,
        put,
        get,
        snapshot,
        wanted,
        service: new AudiobookPartGapReconciliationService(db, dialect.name, [
          {
            id: "library:audiobook",
            kind: "library",
            domain: "audiobook",
            path: dir,
            writable: true,
          },
        ]),
        async close() {
          await runtime.stop();
          await app.close();
          await ctx.cleanup();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    }

    it("pauses/resumes only the selected edition, preserving files, ownership, siblings and prior jobs", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        expect((await f.get()).json().monitoring).toEqual({
          edition: true,
          work: true,
          author: true,
          effective: true,
        });
        expect(await f.wanted()).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: f.edition })])
        );
        const paused = await f.put({ expectedMonitored: true, monitored: false });
        expect(paused.statusCode, paused.body).toBe(200);
        expect(paused.json().monitoring).toEqual({
          edition: false,
          work: true,
          author: true,
          effective: false,
        });
        const after = await f.snapshot();
        expect(after.editions.filter((e) => e.identity_id !== f.edition)).toEqual(
          before.editions.filter((e) => e.identity_id !== f.edition)
        );
        const selected = after.editions.find((e) => e.identity_id === f.edition)!;
        const original = before.editions.find((e) => e.identity_id === f.edition)!;
        expect({
          ...selected,
          monitored: original.monitored,
          updated_at: original.updated_at,
        }).toEqual(original);
        expect({ ...after, editions: [] }).toEqual({ ...before, editions: [] });
        expect((await f.wanted()).some((item) => item.id === f.edition)).toBe(false);
        expect((await f.put({ expectedMonitored: false, monitored: true })).statusCode).toBe(200);
        expect((await f.get()).json().monitoring.effective).toBe(true);
        expect((await f.wanted()).some((item) => item.id === f.edition)).toBe(true);
      } finally {
        await f.close();
      }
    });

    it("rejects stale state, missing editions, incomplete or extra payload fields without writes", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        for (const [payload, id, status] of [
          [{ expectedMonitored: false, monitored: false }, f.edition, 409],
          [{ expectedMonitored: true, monitored: false }, randomUUID(), 404],
          [{ monitored: false }, f.edition, 400],
          [{ expectedMonitored: 1, monitored: false }, f.edition, 400],
          [{ expectedMonitored: true, monitored: false, workMonitored: false }, f.edition, 400],
        ] as const) {
          const result = await f.put(payload, id);
          expect(result.statusCode, result.body).toBe(status);
          expect(await f.snapshot()).toEqual(before);
        }
      } finally {
        await f.close();
      }
    });

    it("requires administrator access and active runtime, including idempotent writes", async () => {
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
          .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" }))
          .execute();
        expect((await f.put({ expectedMonitored: true, monitored: true })).statusCode).toBe(503);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("allows one competing transition from a reviewed old state", async () => {
      const f = await fixture();
      try {
        const results = await Promise.all([
          f.put({ expectedMonitored: true, monitored: false }),
          f.put({ expectedMonitored: true, monitored: false }),
        ]);
        expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
        expect((await f.get()).json().monitoring.edition).toBe(false);
      } finally {
        await f.close();
      }
    });

    it("reports parent-suppressed monitoring without enabling parents or Wanted", async () => {
      const f = await fixture();
      try {
        await f.put({ expectedMonitored: true, monitored: false });
        await f.db
          .updateTable("works")
          .set({ monitored: 0 })
          .where("identity_id", "=", f.work)
          .execute();
        const result = await f.put({ expectedMonitored: false, monitored: true });
        expect(result.statusCode, result.body).toBe(200);
        expect(result.json().monitoring).toEqual({
          edition: true,
          work: false,
          author: true,
          effective: false,
        });
        expect((await f.wanted()).some((item) => item.id === f.edition)).toBe(false);
        await f.db
          .updateTable("works")
          .set({ monitored: 1 })
          .where("identity_id", "=", f.work)
          .execute();
        await f.db
          .updateTable("authors")
          .set({ monitored: 0 })
          .where("identity_id", "=", f.author)
          .execute();
        expect((await f.get()).json().monitoring).toEqual({
          edition: true,
          work: true,
          author: false,
          effective: false,
        });
        expect((await f.wanted()).some((item) => item.id === f.edition)).toBe(false);
      } finally {
        await f.close();
      }
    });

    it("keeps active no-op writes unchanged while refusing corrupt parent or edition monitoring", async () => {
      const f = await fixture();
      try {
        const before = await f.snapshot();
        const noop = await f.put({ expectedMonitored: true, monitored: true });
        expect(noop.statusCode, noop.body).toBe(200);
        expect(noop.json().monitoring.effective).toBe(true);
        expect(await f.snapshot()).toEqual(before);
        for (const table of ["works", "authors", "audiobook_editions"] as const) {
          const id = table === "works" ? f.work : table === "authors" ? f.author : f.edition;
          await f.db
            .updateTable(table)
            .set({ monitored: 2 })
            .where("identity_id", "=", id)
            .execute();
          const corrupt = await f.snapshot();
          expect((await f.get()).json().monitoring).toBeNull();
          expect((await f.put({ expectedMonitored: true, monitored: false })).statusCode).toBe(409);
          expect(await f.snapshot()).toEqual(corrupt);
          await f.db
            .updateTable(table)
            .set({ monitored: 1 })
            .where("identity_id", "=", id)
            .execute();
        }
      } finally {
        await f.close();
      }
    });

    it("refuses a previously reviewed part-gap repair after the edition is paused", async () => {
      const f = await fixture();
      try {
        const targetRef = `audiobook-part:${f.part}`;
        const preview = await f.service.preview(targetRef);
        expect((await f.put({ expectedMonitored: true, monitored: false })).statusCode).toBe(200);
        const before = await f.snapshot();
        await expect(
          f.service.apply({ targetRef, evidenceToken: preview.evidenceToken })
        ).rejects.toMatchObject({ code: "REPRESENTATION_GAP_INELIGIBLE" });
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });
  });
}
