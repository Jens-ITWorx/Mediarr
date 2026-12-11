import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import { FileAssetRepository, MusicRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

for (const dialect of await testDialects()) {
  it(`reviews duplicates in Observe and executes isolated, recoverable music jobs without losing album mappings [${dialect.name}]`, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-dedup-route-"));
    const root = path.join(dir, "media", "music");
    mkdirSync(root, { recursive: true });
    const ctx = await dialect.create();
    const db = ctx.handle.db;
    const runtime = createRuntime(db, { dataDir: dir, masterKey: "42".repeat(32) });
    const app = await buildApp({
      config: loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: dir,
        MEDIARR_LOG_LEVEL: "error",
      }),
      dbHandle: ctx.handle,
      runtime,
    });
    try {
      await app.ready();
      const music = new MusicRepository(db);
      const files = new FileAssetRepository(db);
      const artist = await music.createArtist({ name: "Fixture artist" });
      const assets: { id: string; path: string }[] = [];
      const content = Buffer.from("identical synthetic music bytes; no external media");
      for (const title of ["Original album", "Compilation", "Collection"]) {
        const albumDir = path.join(root, title);
        mkdirSync(albumDir);
        const file = path.join(albumDir, "song.flac");
        writeFileSync(file, content);
        const { trackIds } = await music.addAlbum(artist, {
          title,
          tracks: [{ disc: 1, track: 1, title: "Same song" }],
        });
        const asset = await files.upsertByPath({ path: file, sizeBytes: content.length });
        await music.mapFileToTracks(asset.id, trackIds);
        assets.push({ id: asset.id, path: file });
      }
      const mappings = await db
        .selectFrom("track_file_mappings")
        .selectAll()
        .orderBy("track_id")
        .execute();
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" },
      });
      const admin = `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`;
      const post = (suffix: string, payload: object, cookie = admin) =>
        app.inject({
          method: "POST",
          url: `/api/v1/music/deduplication${suffix}`,
          headers: { cookie },
          payload,
        });
      const get = () =>
        app.inject({
          method: "GET",
          url: "/api/v1/music/deduplication",
          headers: { cookie: admin },
        });
      const finish = async (id: string) => {
        await runtime.engine.start();
        try {
          await vi.waitFor(
            async () => {
              const job = await runtime.engine.get(id);
              expect(job?.status, job?.error ?? "").toBe("succeeded");
            },
            { timeout: 10000, interval: 50 }
          );
        } finally {
          await runtime.engine.stop();
        }
        return (await runtime.engine.get(id))!;
      };
      await runtime.mode.setObserve(true);
      await createUser(db, { username: "viewer", password: "correct-horse-viewer", role: "user" });
      const login = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { username: "viewer", password: "correct-horse-viewer" },
      });
      const viewer = `mediarr_session=${login.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`;
      expect((await post("/recover-lock", {}, viewer)).statusCode).toBe(403);
      const absentLock = await post("/recover-lock", {});
      expect(absentLock.statusCode, absentLock.body).toBe(409);
      expect(absentLock.json().message).toMatch(/lock/i);
      expect((await post("/scan", {}, viewer)).statusCode).toBe(403);
      for (const payload of [
        { root: dir },
        { path: "../../outside" },
        { continueJobId: "../outside" },
      ])
        expect((await post("/scan", payload)).statusCode).toBe(400);
      const scan = await post("/scan", {});
      expect(scan.statusCode, scan.body).toBe(200);
      const scanJob = await finish(scan.json().jobId);
      expect(JSON.parse(scanJob.result!)).toMatchObject({
        checked: 3,
        complete: true,
        groups: [expect.objectContaining({ potentialSavingsBytes: content.length * 2 })],
      });
      const preview = async (duplicate: number) => {
        const response = await post("/plans", {
          scanJobId: scanJob.id,
          canonicalAssetId: assets[0]!.id,
          duplicateAssetId: assets[duplicate]!.id,
        });
        expect(response.statusCode, response.body).toBe(200);
        return response.json() as { id: string; revision: string };
      };
      const first = await preview(1);
      const second = await preview(2);
      expect(statSync(assets[0]!.path, { bigint: true }).ino).not.toBe(
        statSync(assets[1]!.path, { bigint: true }).ino
      );
      expect(readdirSync(path.dirname(assets[1]!.path))).toEqual(["song.flac"]);
      expect(
        (await post(`/plans/${first.id}/execute`, { revision: first.revision })).statusCode
      ).toBe(503);
      expect(
        (await post(`/plans/${first.id}/finalize`, { revision: first.revision })).statusCode
      ).toBe(503);
      expect(
        (
          await post("/plans", {
            scanJobId: scanJob.id,
            canonicalAssetId: assets[0]!.id,
            duplicateAssetId: assets[1]!.id,
            path: "../../outside",
          })
        ).statusCode
      ).toBe(400);
      await runtime.mode.setObserve(false);
      const normalRecovery = await post("/recover-lock", {});
      expect(normalRecovery.statusCode, normalRecovery.body).toBe(409);
      expect(normalRecovery.json().message).toContain("Enter Observe");
      const execute = await post(`/plans/${first.id}/execute`, { revision: first.revision });
      expect(execute.statusCode, execute.body).toBe(200);
      expect(
        (await post(`/plans/${first.id}/execute`, { revision: first.revision })).json()
      ).toEqual(execute.json());
      expect(
        (await post(`/plans/${second.id}/execute`, { revision: second.revision })).statusCode
      ).toBe(409);
      expect(
        (await post(`/plans/${first.id}/finalize`, { revision: first.revision })).statusCode
      ).toBe(409);
      expect((await get()).json().plans).toContainEqual(
        expect.objectContaining({ id: first.id, status: "executing" })
      );
      const executed = await finish(execute.json().jobId);
      expect(JSON.parse(executed.result!)).toMatchObject({ status: "completed" });
      expect(statSync(assets[0]!.path, { bigint: true }).ino).toBe(
        statSync(assets[1]!.path, { bigint: true }).ino
      );
      expect(
        await db.selectFrom("track_file_mappings").selectAll().orderBy("track_id").execute()
      ).toEqual(mappings);
      expect((await get()).json().plans).toContainEqual(
        expect.objectContaining({
          id: first.id,
          status: "completed",
          retainedBytes: content.length,
          reclaimedBytes: 0,
        })
      );
      const finalize = await post(`/plans/${first.id}/finalize`, { revision: first.revision });
      expect(finalize.statusCode, finalize.body).toBe(200);
      const finalized = await finish(finalize.json().jobId);
      expect(JSON.parse(finalized.result!)).toMatchObject({ status: "completed" });
      expect(readdirSync(path.dirname(assets[1]!.path))).toEqual(["song.flac"]);
      expect((await get()).json().plans).toContainEqual(
        expect.objectContaining({
          id: first.id,
          status: "completed",
          retainedBytes: 0,
          reclaimedBytes: content.length,
        })
      );
      // A fresh review is needed after the canonical file gains another link.
      const rescan = await post("/scan", {});
      const rescanJob = await finish(rescan.json().jobId);
      const report = JSON.parse(rescanJob.result!);
      expect(report.groups[0].potentialSavingsBytes).toBe(content.length);
      // Unregister the third independent copy: already-linked album paths need no more storage.
      await db
        .deleteFrom("track_file_mappings")
        .where("file_asset_id", "=", assets[2]!.id)
        .execute();
      const linkedScan = await post("/scan", {});
      const linkedJob = await finish(linkedScan.json().jobId);
      expect(JSON.parse(linkedJob.result!)).toMatchObject({
        checked: 2,
        complete: true,
        groups: [expect.objectContaining({ potentialSavingsBytes: 0 })],
      });
    } finally {
      await runtime.stop();
      await app.close();
      await ctx.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 40000);
}
