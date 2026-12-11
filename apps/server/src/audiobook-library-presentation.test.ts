import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import type { Db } from "@mediarr/database";
import { FileAssetRepository } from "@mediarr/domain";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

for (const dialect of await testDialects())
  describe(`Audiobook library presentation [${dialect.name}]`, () => {
    let app: Awaited<ReturnType<typeof buildApp>>;
    let runtime: ReturnType<typeof createRuntime>;
    let cleanup: () => Promise<void>;
    let dir: string;
    let cookie: string;
    let work: string;
    let otherWork: string;
    let db: Db;
    const ids: string[] = [];
    beforeAll(async () => {
      const ctx = await dialect.create();
      db = ctx.handle.db;
      cleanup = ctx.cleanup;
      dir = mkdtempSync(path.join(tmpdir(), "mediarr-audio-presentation-"));
      runtime = createRuntime(ctx.handle.db, { dataDir: dir });
      app = await buildApp({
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
      cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
      const repo = new AudiobookRepository(ctx.handle.db);
      work = await repo.findOrCreateWork(await repo.findOrCreateAuthor({ name: "First Author" }), {
        title: "Shared title",
      });
      otherWork = await repo.findOrCreateWork(
        await repo.findOrCreateAuthor({ name: "Other Author" }),
        { title: "Shared title" }
      );
      ids.push(
        await repo.createEdition({
          workIdentityId: work,
          narrators: ["Narrator A"],
          language: "en",
          abridged: false,
          totalDurationSeconds: 7200,
        })
      );
      ids.push(
        await repo.createEdition({
          workIdentityId: work,
          narrators: ["Narrator B"],
          language: "nl",
          abridged: true,
          subtitle: "Short edition",
          totalDurationSeconds: 3600,
        })
      );
      ids.push(
        await repo.createEdition({ workIdentityId: otherWork, narrators: [], language: null })
      );
    });
    afterAll(async () => {
      await runtime?.stop();
      await app?.close();
      await cleanup?.();
      if (dir) rmSync(dir, { recursive: true, force: true });
    });
    it("exposes genuine work grouping and edition distinctions without collapsing unrelated titles", async () => {
      const response = await app.inject({
        method: "GET",
        url: "/api/v1/audiobooks",
        headers: { cookie },
      });
      expect(response.statusCode, response.body).toBe(200);
      const rows = response.json().editions;
      expect(rows).toHaveLength(3);
      expect(new Set(rows.map((row: { id: string }) => row.id))).toEqual(new Set(ids));
      expect(rows.filter((row: { workId: string }) => row.workId === work)).toHaveLength(2);
      expect(rows.filter((row: { workId: string }) => row.workId === otherWork)).toHaveLength(1);
      expect(rows.find((row: { id: string }) => row.id === ids[1])).toMatchObject({
        narrators: ["Narrator B"],
        language: "nl",
        abridged: 1,
        subtitle: "Short edition",
        totalDurationSeconds: 3600,
      });
      for (const id of ids)
        expect(
          (
            await app.inject({
              method: "GET",
              url: `/api/v1/audiobooks/${id}`,
              headers: { cookie },
            })
          ).statusCode
        ).toBe(200);
    });
    it("exposes canonical edition disk totals without summing shared representation assets", async () => {
      const repo = new AudiobookRepository(db);
      const assets = new FileAssetRepository(db);
      const first = await assets.upsertByPath({ path: path.join(dir, "first.mp3"), sizeBytes: 20 });
      const second = await assets.upsertByPath({ path: path.join(dir, "second.mp3"), sizeBytes: 30 });
      const reps = [
        await repo.createRepresentation({ editionIdentityId: ids[0]!, kind: "multi-file", source: "acquired", isDefault: true }),
        await repo.createRepresentation({ editionIdentityId: ids[0]!, kind: "single-file", source: "generated" }),
      ];
      await repo.addPart({ representationId: reps[0]!, part: 1, status: "present", fileAssetId: first.id });
      await repo.addPart({ representationId: reps[1]!, part: 1, status: "present", fileAssetId: first.id });
      await repo.addPart({ representationId: reps[1]!, part: 2, status: "present", fileAssetId: second.id });
      const parts = await db.selectFrom("audiobook_parts").selectAll().execute();
      const size = async () => {
        const response = await app.inject({ method: "GET", url: `/api/v1/audiobooks/${ids[0]}/representations`, headers: { cookie } });
        expect(response.statusCode, response.body).toBe(200);
        return response.json().sizeBytes;
      };
      expect(await size()).toBe(50);
      await db.updateTable("file_assets").set({ missing_since: "2026-01-01T00:00:00.000Z" }).where("id", "=", second.id).execute();
      expect(await size()).toBe(20);
      await db.updateTable("file_assets").set({ size_bytes: -1 }).where("id", "=", first.id).execute();
      expect(await size()).toBeNull();
      await db.updateTable("file_assets").set({ size_bytes: 0 }).where("id", "=", first.id).execute();
      expect(await size()).toBe(0);
      expect(await db.selectFrom("audiobook_parts").selectAll().execute()).toEqual(parts);
    });
  });
