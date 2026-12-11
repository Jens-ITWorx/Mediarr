import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, MusicRepository } from "@mediarr/domain";
import type { FfprobeRunner } from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * M-slskd — the FULL server/runtime contract test the second review required: a configured slskd
 * integration → runtime registration → search → candidate → transfer → journaled music import →
 * fulfillment, using the existing @mediarr/soulseek pipeline (no parallel flow). A scriptable mock
 * slskd HTTP server stands in for the external service. Runs on BOTH dialects (the journaled music
 * import writes DB rows through Kysely — dialect portability is proven here too).
 */
const json = (res: ServerResponse, code: number, body: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));

// ffprobe fake: report a lossless FLAC track with the album's duration
let probeHook: ((file: string) => Promise<void>) | undefined;
let probeCodec = "flac";
const ffprobe: FfprobeRunner = async (file) => {
  await probeHook?.(file);
  return JSON.stringify({ format: { format_name: probeCodec, duration: "180.0" }, streams: [{ codec_type: "audio", codec_name: probeCodec, channels: 2 }] });
};

interface SearchScript { remoteFilename: string; onlyQuery: string | null; queries: string[] }

function startMockSlskd(script: SearchScript, downloadsRoot: string): Promise<{ server: Server; base: string }> {
  const searches = new Map<string, unknown[]>();
  const batches = new Map<string, unknown>();
  const server = createServer((req: IncomingMessage, res) => {
    const url = new URL(req.url ?? "", "http://localhost");
    const p = url.pathname;
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      if (p === "/api/v0/application") return json(res, 200, { version: "0.26.0" });
      if (p === "/api/v0/searches" && req.method === "POST") {
        const { searchText } = JSON.parse(body) as { searchText: string };
        script.queries.push(searchText);
        const id = `s-${searches.size + 1}`;
        const peerResponse = { username: "peer1", hasFreeUploadSlot: true, uploadSpeed: 5_000_000, queueLength: 0, files: [{ filename: script.remoteFilename, size: 30_000_000 }] };
        searches.set(id, script.onlyQuery === null || script.onlyQuery === searchText ? [peerResponse] : []);
        return json(res, 200, { id });
      }
      if (p.startsWith("/api/v0/searches/") && req.method === "GET") return json(res, 200, { isComplete: true, responses: searches.get(p.split("/").pop()!) ?? [] });
      if (p === "/api/v0/transfers/downloads/batches" && req.method === "POST") {
        const request = JSON.parse(body) as { id: string; username: string; options: { destination: string } };
        const completedDir = path.join(downloadsRoot, request.options.destination);
        mkdirSync(completedDir, { recursive: true });
        writeFileSync(path.join(completedDir, script.remoteFilename.split(/[\\/]/).at(-1)!), Buffer.from("FLAC-bytes"));
        const batch = { id: request.id, username: request.username, transfers: [{ filename: script.remoteFilename, state: "Completed, Succeeded", size: 30_000_000, bytesTransferred: 30_000_000 }] };
        batches.set(request.id, batch);
        return json(res, 201, { batch, failures: [] });
      }
      if (p.startsWith("/api/v0/transfers/downloads/batches/") && req.method === "GET") {
        return json(res, 200, batches.get(p.split("/").pop()!) ?? { id: "missing", transfers: [] });
      }
      json(res, 404, {});
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, base: `http://127.0.0.1:${(server.address() as { port: number }).port}` })));
}

for (const dialect of await testDialects()) {
  describe(`Soulseek/slskd product runtime wiring (F12) [${dialect.name}]`, () => {
    let server: Server;
    let app: FastifyInstance;
    let dbCtx: TestDbContext;
    let runtime: Runtime;
    let tmp: string;
    let albumId: string;
    let cookie: string;
    let validSettings: string;
    let searchScript: SearchScript;

    beforeAll(async () => {
      tmp = mkdtempSync(path.join(tmpdir(), "mediarr-slskrt-"));
      const downloadsRoot = path.join(tmp, "downloads");
      mkdirSync(downloadsRoot, { recursive: true });
      const remoteFilename = "@@share\\Test Artist\\Test Album\\01 Track One.flac";

      searchScript = { remoteFilename, onlyQuery: null, queries: [] };
      ({ server } = await startMockSlskd(searchScript, downloadsRoot));
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

      dbCtx = await dialect.create();
      const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
      runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp, appConfig: { allowPrivateHosts: ["127.0.0.1"] }, ffprobeRunner: ffprobe });
      app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
      await app.ready();

      // seed an artist + album + one track
      const music = new MusicRepository(dbCtx.handle.db);
      const artistId = await music.createArtist({ name: "Test Artist" });
      const added = await music.addAlbum(artistId, { title: "Test Album", releaseYear: 2020, tracks: [{ disc: 1, track: 1, title: "Track One", durationSeconds: 180 }] });
      albumId = added.albumId;
      const defaultEdition = await dbCtx.handle.db.selectFrom("album_editions").selectAll().where("id", "=", added.editionId).executeTakeFirstOrThrow();
      const alternateId = randomUUID();
      await dbCtx.handle.db.insertInto("album_editions").values({ ...defaultEdition, id: alternateId, name: "Unselected edition", is_default: 0 }).execute();
      await music.addTracks(alternateId, [{ disc: 1, track: 1, title: "Unselected track", durationSeconds: 240 }]);

      // configure the slskd integration pointing at the mock
      validSettings = JSON.stringify({ url: base, apiKey: "secret", pathMappings: [{ remotePrefix: "/downloads", localPrefix: downloadsRoot }] });
      await dbCtx.handle.db.insertInto("integrations").values({ id: randomUUID(), kind: "slskd", name: "slskd", settings: validSettings, enabled: 1, last_health: null, last_health_at: null, created_at: nowIso(), updated_at: nowIso() }).execute();

      await runtime.start(); // the ingress test enqueues a job the engine must run
      const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
      cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    });

    afterAll(async () => {
      // Keep a stalled CI hook attributable without raising its timeout or abandoning cleanup.
      let phase = "runtime.stop";
      const diagnostic = setTimeout(() => {
        console.error(`Soulseek fixture teardown still pending [${dialect.name}]: ${phase}`);
      }, 20_000);
      diagnostic.unref();
      try {
        await runtime.stop();
        server.close();
        phase = "app.close";
        await app.close();
        phase = "database.cleanup";
        await dbCtx.cleanup();
        rmSync(tmp, { recursive: true, force: true });
      } finally {
        clearTimeout(diagnostic);
      }
    });

    it("reports the integration as configured (search-source discovery)", async () => {
      expect(await runtime.soulseek.isConfigured()).toBe(true);
    });

    it("V4-F16: acquires via the PRODUCT ingress — HTTP → guarded command → soulseek.acquire job → journaled import", async () => {
      // a real API action, NOT a direct runtime.soulseek call
      const res = await app.inject({ method: "POST", url: `/api/v1/music/albums/${albumId}/acquire`, headers: { cookie } });
      expect(res.statusCode).toBe(202);
      const jobId = res.json().jobId as string;
      expect(jobId).toBeTruthy();
      // the JobEngine runs soulseek.acquire → mock slskd → transfer → Media Truth → journaled import
      for (let i = 0; i < 300; i++) {
        const j = await runtime.engine.get(jobId);
        if (j?.status === "succeeded" || j?.status === "failed") break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect((await runtime.engine.get(jobId))?.status).toBe("succeeded");
      // the track now has a library file — fulfillment reached MusicRepository through the product path
      const files = await dbCtx.handle.db.selectFrom("track_file_mappings").selectAll().execute();
      expect(files.length).toBeGreaterThanOrEqual(1);
      const transfer = await dbCtx.handle.db.selectFrom("soulseek_transfers")
        .selectAll().where("resource_ref", "=", `album:${albumId}`).executeTakeFirstOrThrow();
      expect(transfer.snapshot_id).toBeTruthy();
      const snapshot = await dbCtx.handle.db.selectFrom("soulseek_candidate_snapshots")
        .selectAll().where("id", "=", transfer.snapshot_id!).executeTakeFirstOrThrow();
      expect(snapshot.decision).toBe("selected");
      expect(snapshot.resource_ref).toBe(transfer.resource_ref);
      expect(JSON.parse(snapshot.candidate).username).toBe(transfer.username);
      const envelope = JSON.parse(transfer.candidate);
      expect(envelope).toMatchObject({ version: 2, binding: { albumIdentityId: albumId }, policy: { requireLossless: true, allowUpgrade: false } });
      expect(envelope.binding.tracks).toHaveLength(1);
      const intents = await dbCtx.handle.db.selectFrom("music_import_fulfillments").selectAll().where("transfer_id", "=", transfer.id).execute();
      expect(intents).toHaveLength(1);
      expect(intents[0]).toMatchObject({ status: "completed", track_id: envelope.binding.tracks[0].id, file_asset_id: files[0]!.file_asset_id });
    });

    it("acquires an explicit MP3 target through governed policy HTTP and the product job", async () => {
      const db = dbCtx.handle.db;
      const music = new MusicRepository(db);
      const artist = await music.createArtist({ name: "MP3 Artist" });
      const target = await music.addAlbum(artist, { title: "MP3 Album", tracks: [{ disc: 1, track: 1, title: "Track One", durationSeconds: 180 }] });
      const policyUrl = `/api/v1/music/albums/${target.albumId}/quality-policy`;
      const current = await app.inject({ method: "GET", url: policyUrl, headers: { cookie } });
      expect(current.statusCode).toBe(200);
      const renditionTarget = { version: 1, tier: "lossy", codec: "mp3" };
      const saved = await app.inject({ method: "PUT", url: policyUrl, headers: { cookie }, payload: { expectedRevision: current.json().revision, set: { minFormatTier: "lossy", renditionTarget }, reset: [] } });
      expect(saved.statusCode).toBe(200);
      const originalFilename = searchScript.remoteFilename;
      searchScript.remoteFilename = "@@share\\MP3 Artist\\MP3 Album\\01 Track One.mp3";
      probeCodec = "mp3";
      try {
        const res = await app.inject({ method: "POST", url: `/api/v1/music/albums/${target.albumId}/acquire`, headers: { cookie } });
        expect(res.statusCode).toBe(202);
        const jobId = res.json().jobId as string;
        for (let i = 0; i < 300; i++) {
          const job = await runtime.engine.get(jobId);
          if (job?.status === "succeeded" || job?.status === "failed") break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect((await runtime.engine.get(jobId))?.status).toBe("succeeded");
        const transfer = await db.selectFrom("soulseek_transfers").selectAll().where("resource_ref", "=", `album:${target.albumId}`).executeTakeFirstOrThrow();
        expect(transfer.state).toBe("imported");
        expect(JSON.parse(transfer.candidate)).toMatchObject({ policy: { requireLossless: false, allowUpgrade: false }, qualityPolicy: { policy: { renditionTarget } } });
        const mappings = await db.selectFrom("track_file_mappings").selectAll().where("track_id", "=", target.trackIds[0]!).execute();
        expect(mappings).toHaveLength(1);
        expect((await db.selectFrom("music_import_fulfillments").selectAll().where("transfer_id", "=", transfer.id).execute())[0]?.status).toBe("completed");
        const occupied = await runtime.soulseek.acquireAlbum({ albumIdentityId: target.albumId, resourceRef: `album:${target.albumId}` });
        expect(occupied).toMatchObject({ status: "blocked", fulfilledTracks: 0 });
        expect(await db.selectFrom("track_file_mappings").selectAll().where("track_id", "=", target.trackIds[0]!).execute()).toEqual(mappings);
      } finally {
        searchScript.remoteFilename = originalFilename;
        probeCodec = "flac";
      }
    });

    it.each([
      { presentDisc: 1, missingNumber: 2 },
      { presentDisc: 2, missingNumber: 1 },
    ])("acquires a missing track through HTTP without rewriting present disc $presentDisc", async ({ presentDisc, missingNumber }) => {
      const db = dbCtx.handle.db;
      const music = new MusicRepository(db);
      const artist = await music.createArtist({ name: "Partial Artist" });
      const target = await music.addAlbum(artist, { title: "Partial Album", tracks: [
        { disc: presentDisc, track: 1, title: "Present Track", durationSeconds: 180 },
        { disc: 1, track: missingNumber, title: "Track One", durationSeconds: 180 },
      ] });
      const originalPath = path.join(tmp, "present-original.flac");
      const originalBytes = Buffer.from("original-preservation-fixture");
      writeFileSync(originalPath, originalBytes);
      const original = await new FileAssetRepository(db).upsertByPath({ path: originalPath, sizeBytes: originalBytes.length });
      await music.mapFileToTracks(original.id, [target.trackIds[0]!]);
      const originalMappings = await db.selectFrom("track_file_mappings").selectAll().where("track_id", "=", target.trackIds[0]!).execute();
      const originalAsset = await db.selectFrom("file_assets").selectAll().where("id", "=", original.id).executeTakeFirstOrThrow();
      const previousFilename = searchScript.remoteFilename;
      searchScript.remoteFilename = `@@share\\Partial Artist\\Partial Album\\0${missingNumber} Track One.flac`;
      searchScript.onlyQuery = "Partial Artist Track One";
      searchScript.queries = [];
      try {
        const response = await app.inject({ method: "POST", url: `/api/v1/music/albums/${target.albumId}/acquire`, headers: { cookie } });
        expect(response.statusCode).toBe(202);
        const jobId = response.json().jobId as string;
        for (let i = 0; i < 300; i++) {
          const job = await runtime.engine.get(jobId);
          if (job?.status === "succeeded" || job?.status === "failed") break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect((await runtime.engine.get(jobId))?.status).toBe("succeeded");
        expect(searchScript.queries).toEqual(["Partial Artist Partial Album", "Partial Album", "Partial Artist Track One"]);
        const transfer = await db.selectFrom("soulseek_transfers").selectAll().where("resource_ref", "=", `album:${target.albumId}`).executeTakeFirstOrThrow();
        const envelope = JSON.parse(transfer.candidate);
        expect(envelope).toMatchObject({ version: 2, policy: { allowUpgrade: false, requireLossless: true } });
        expect(envelope.binding.tracks).toHaveLength(2);
        const snapshot = await db.selectFrom("soulseek_candidate_snapshots").selectAll().where("id", "=", transfer.snapshot_id!).executeTakeFirstOrThrow();
        expect(JSON.parse(snapshot.match_evidence).wantedTrackIds).toEqual([target.trackIds[1]]);
        expect(JSON.parse(snapshot.match_evidence).editionTrackPositions).toEqual(envelope.binding.tracks.map(
          ({ id, discNumber, trackNumber, title }: { id: string; discNumber: number; trackNumber: number; title: string }) => ({ id, discNumber, trackNumber, title })
        ));
        expect(JSON.parse(snapshot.completeness!)).toMatchObject({ expectedTracks: 1, matchedTracks: 1, complete: true });
        const intents = await db.selectFrom("music_import_fulfillments").selectAll().where("transfer_id", "=", transfer.id).execute();
        expect(intents).toHaveLength(1);
        expect(intents[0]).toMatchObject({ status: "completed", track_id: target.trackIds[1] });
        expect(await db.selectFrom("track_file_mappings").selectAll().where("track_id", "=", target.trackIds[1]!).execute()).toHaveLength(1);
        expect(await db.selectFrom("track_file_mappings").selectAll().where("track_id", "=", target.trackIds[0]!).execute()).toEqual(originalMappings);
        expect(await db.selectFrom("file_assets").selectAll().where("id", "=", original.id).executeTakeFirstOrThrow()).toEqual(originalAsset);
        expect(readFileSync(originalPath)).toEqual(originalBytes);
      } finally {
        searchScript.remoteFilename = previousFilename;
        searchScript.onlyQuery = null;
        searchScript.queries = [];
      }
    });

    it("the acquire ingress requires admin (no anonymous acquisition)", async () => {
      const res = await app.inject({ method: "POST", url: `/api/v1/music/albums/${albumId}/acquire` });
      expect(res.statusCode).toBe(401);
    });

    it("rechecks job authority after probing and preserves source bytes when Observe takes effect", async () => {
      const db = dbCtx.handle.db;
      const music = new MusicRepository(db);
      const artist = await music.createArtist({ name: "Mode change artist" });
      const target = await music.addAlbum(artist, { title: "Mode change album", tracks: [{ disc: 1, track: 1, title: "Track One", durationSeconds: 180 }] });
      let source = "";
      probeHook = async (file) => {
        source = file;
        await db.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
          .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" })).execute();
      };
      try {
        const jobId = await runtime.engine.enqueue("soulseek.acquire", { albumIdentityId: target.albumId }, { resourceRef: `album:${target.albumId}`, maxAttempts: 1 });
        for (let i = 0; i < 300; i++) {
          const job = await runtime.engine.get(jobId);
          if (job?.status === "succeeded" || job?.status === "failed") break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(source).not.toBe("");
        expect(existsSync(source)).toBe(true);
        expect(await db.selectFrom("track_file_mappings").selectAll().where("track_id", "in", target.trackIds).execute()).toEqual([]);
        expect(await db.selectFrom("music_import_fulfillments").selectAll().where("edition_id", "=", target.editionId).execute()).toEqual([]);
      } finally {
        probeHook = undefined;
        await db.deleteFrom("app_settings").where("key", "=", "runtime.denyAllSideEffects").execute();
      }
    });

    it("degrades cleanly when slskd is not configured", async () => {
      await dbCtx.handle.db.updateTable("integrations").set({ enabled: 0 }).where("kind", "=", "slskd").execute();
      expect(await runtime.soulseek.isConfigured()).toBe(false);
      const result = await runtime.soulseek.acquireAlbum({ albumIdentityId: albumId, resourceRef: `album:${albumId}` });
      expect(result.status).toBe("unconfigured");
      await dbCtx.handle.db.updateTable("integrations").set({ enabled: 1 }).where("kind", "=", "slskd").execute();
    });

    it("treats malformed path mappings as unconfigured instead of throwing", async () => {
      await dbCtx.handle.db.updateTable("integrations").set({ settings: JSON.stringify({ url: "http://slskd.invalid", pathMappings: [{}] }) }).where("kind", "=", "slskd").execute();
      await expect(runtime.soulseek.isConfigured()).resolves.toBe(false);
      await dbCtx.handle.db.updateTable("integrations").set({ settings: validSettings }).where("kind", "=", "slskd").execute();
    });
  });
}
