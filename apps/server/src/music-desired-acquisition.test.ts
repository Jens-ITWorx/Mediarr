import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  MusicRepository,
  PolicyRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import type { SafeHttpClient } from "@mediarr/networking";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import {
  captureMusicRenditionBinding,
  captureMusicDesiredRenditionBinding,
  readMusicRenditionDesiredAssignment,
  saveMusicRenditionDesiredAssignment,
  type MusicDesiredRenditionBinding,
  SoulseekTransferManager,
  SlskdDownloadExecutor,
  SlskdClient,
} from "@mediarr/soulseek";
import { SoulseekService } from "./services/soulseek.js";
import { createRuntime } from "./services/runtime.js";
import { enqueueMusicRenditionDesiredAcquisition } from "./services/musicRenditionDesiredAcquisition.js";
import { inspectMusicRenditionDesiredPendingHistory } from "./services/musicRenditionDesiredPendingHistory.js";

describe.each(await testDialects())("desired Music service [$name]", ({ create }) => {
  let ctx: TestDbContext, db: Db, temp: string, binding: MusicDesiredRenditionBinding;
  let calls: string[], source: string, jobId: string;
  let denied: boolean, searchHook: (() => Promise<void>) | undefined;
  let loseAcknowledgement: boolean;
  let mutationHook: ((connection: Db) => Promise<void>) | undefined;
  const bytes = Buffer.from("synthetic desired MP3 bytes");
  let remote: string;
  beforeEach(async () => {
    ctx = await create();
    db = ctx.handle.db;
    temp = await mkdtemp(path.join(tmpdir(), "mediarr-desired-service-"));
    calls = [];
    remote = "@@/Desired album/01 First track.mp3";
    source = "";
    denied = false;
    loseAcknowledgement = false;
    mutationHook = undefined;
    searchHook = undefined;
    jobId = randomUUID();
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Desired artist" });
    const album = await music.addAlbum(artist, {
      title: "Desired album",
      tracks: [
        { disc: 1, track: 1, title: "First track", durationSeconds: 60 },
        { disc: 1, track: 2, title: "Second track", durationSeconds: 90 },
      ],
    });
    const roots = new RootFolderRepository(db),
      profiles = new RepresentationProfileRepository(db);
    const preparedRoot = await roots.create({
      domain: "music",
      path: path.join(temp, "prepared"),
      label: "Prepared",
    });
    const desiredRoot = await roots.create({
      domain: "music",
      path: path.join(temp, "desired"),
      label: "Desired",
    });
    const flac = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
    const mp3 = { version: 1 as const, tier: "lossy" as const, codec: "mp3" };
    const slots = (rootFolderId: string, audioTarget: typeof flac | typeof mp3) => [
      {
        key: "primary",
        label: "Primary",
        rootFolderId,
        audioTarget,
        qualityProfileId: null,
        clientTag: "music",
        required: true,
      },
    ];
    const profileId = await profiles.create({
      domain: "music",
      name: "Prepared",
      slots: slots(preparedRoot, flac),
    });
    const desiredProfileId = await profiles.create({
      domain: "music",
      name: "Desired",
      slots: slots(desiredRoot, mp3),
    });
    const target = {
      albumIdentityId: album.albumId,
      editionId: album.editionId,
      representationId: randomUUID(),
    };
    const now = new Date().toISOString();
    await db
      .insertInto("music_representations")
      .values({
        id: target.representationId,
        edition_id: target.editionId,
        profile_id: profileId,
        root_folder_id: preparedRoot,
        slot_key: "primary",
        audio_target: JSON.stringify(flac),
        configuration_revision: "a".repeat(64),
        status: "prepared",
        created_at: now,
      })
      .execute();
    await new PolicyRepository(db).setFields(
      { scopeType: "library", scopeId: desiredRoot },
      { minFormatTier: "lossy" }
    );
    const assignment = await readMusicRenditionDesiredAssignment(db, target);
    await saveMusicRenditionDesiredAssignment(
      db,
      target,
      {
        expectedRevision: assignment.revision,
        assignment: { profileId: desiredProfileId, rootFolderId: desiredRoot, audioTarget: mp3 },
      },
      async () => {}
    );
    const preparedBinding = await captureMusicRenditionBinding(db, target);
    binding = await captureMusicDesiredRenditionBinding(db, {
      target,
      preparedBinding,
      track: preparedBinding.tracks.find((t) => t.trackNumber === 1)!,
    });
    await db
      .insertInto("integrations")
      .values({
        id: randomUUID(),
        kind: "slskd",
        name: "Synthetic",
        settings: JSON.stringify({
          url: "http://fixture.invalid",
          apiKey: "synthetic-only",
          pathMappings: [
            {
              remotePrefix: path.join(temp, "downloads"),
              localPrefix: path.join(temp, "downloads"),
            },
          ],
        }),
        enabled: 1,
        last_health: null,
        last_health_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
  });
  afterEach(async () => {
    await ctx?.cleanup();
    if (temp) await rm(temp, { recursive: true, force: true });
  });
  function provider() {
    const batches = new Map<string, unknown>();
    const http = {
      request: async (raw: string | URL, options?: { method?: string; body?: string }) => {
        const url = new URL(String(raw));
        const method = options?.method ?? "GET";
        calls.push(`${method} ${url.pathname}`);
        let body: unknown;
        if (url.pathname === "/api/v0/application") body = { version: "0.26.0" };
        else if (url.pathname === "/api/v0/searches") body = { id: "desired-search" };
        else if (url.pathname.startsWith("/api/v0/searches/")) {
          await searchHook?.();
          body = {
            isComplete: true,
            responses: [
              {
                username: "synthetic-peer",
                hasFreeUploadSlot: true,
                uploadSpeed: 5_000_000,
                queueLength: 0,
                files: [{ filename: remote, size: bytes.length }],
              },
            ],
          };
        } else if (url.pathname === "/api/v0/transfers/downloads/batches") {
          const request = JSON.parse(options?.body ?? "{}");
          source = path.join(
            temp,
            "downloads",
            request.options.destination,
            remote.split("/").at(-1)!
          );
          await mkdir(path.dirname(source), { recursive: true });
          await writeFile(source, bytes);
          const batch = {
            id: request.id,
            username: request.username,
            transfers: [
              {
                filename: remote,
                state: "Completed, Succeeded",
                size: bytes.length,
                bytesTransferred: bytes.length,
              },
            ],
          };
          batches.set(request.id, batch);
          if (loseAcknowledgement) {
            loseAcknowledgement = false;
            throw new Error("Accepted synthetic batch; acknowledgement lost");
          }
          body = { batch, failures: [] };
        } else if (url.pathname.startsWith("/api/v0/transfers/downloads/batches/"))
          body = batches.get(url.pathname.split("/").at(-1)!);
        else throw new Error("Unexpected synthetic request");
        const text = JSON.stringify(body);
        return {
          statusCode: 200,
          headers: {},
          body: Buffer.from(text),
          url: String(raw),
          text: () => text,
          json: () => body,
        };
      },
    } as unknown as SafeHttpClient;
    return http;
  }
  function service() {
    return new SoulseekService(db, provider(), {
      musicLibraryRoot: path.join(temp, "wrong-default"),
      pollMs: 1,
      maxPollMs: 1000,
      authorizeMutate: async (connection = db) => {
        await mutationHook?.(connection);
        return denied ? null : mintTestCapability("DB_MUTATE", "test.desired-service");
      },
      authorizeWrite: testWriteAuthorizer(),
      ffprobeRunner: async () =>
        JSON.stringify({
          format: { format_name: "mp3", duration: String(binding.track.durationSeconds) },
          streams: [{ codec_type: "audio", codec_name: "mp3", channels: 2 }],
        }),
    });
  }
  const input = () => ({
    target: binding.target,
    trackId: binding.track.id,
    expectedPreparedRevision: binding.preparedBinding.revision,
    expectedDesiredRevision: binding.revision,
    executionJobId: jobId,
    executionOwnerId: `job:${jobId}`,
    assertActive: async () => {},
    authorizeDownload: async () =>
      denied ? null : mintTestCapability("ACQUISITION", "test.desired-service"),
  });
  it.each(["imported", "completed"])(
    "imports only the desired track and reopens %s without new effects",
    async (transferState) => {
      const before = await db.selectFrom("music_representations").selectAll().execute();
      const result = await service().acquireDesiredRendition(input());
      expect(result).toMatchObject({ status: "fulfilled", fulfilledTracks: 1 });
      expect(await readFile(source)).toEqual(bytes);
      const files = await db.selectFrom("file_assets").selectAll().execute();
      expect(files).toHaveLength(1);
      const relative = path.relative(path.join(temp, "desired"), path.resolve(files[0]!.path));
      expect(path.isAbsolute(relative)).toBe(false);
      expect(relative.split(path.sep)[0]).not.toBe("..");
      expect(
        await db.selectFrom("music_representation_files").select("track_id").execute()
      ).toEqual([{ track_id: binding.track.id }]);
      expect(await db.selectFrom("music_representations").selectAll().execute()).toEqual(before);
      await db
        .updateTable("soulseek_transfers")
        .set({ state: transferState })
        .where("id", "=", result.transferId!)
        .execute();
      const requests = [...calls];
      expect(await service().acquireDesiredRendition(input())).toMatchObject({
        status: "fulfilled",
        fulfilledTracks: 1,
      });
      expect(calls).toEqual(requests);
      denied = true;
      await db.updateTable("integrations").set({ enabled: 0 }).execute();
      const beforeRecovery = await db.selectFrom("soulseek_transfers").selectAll().execute();
      const recoveryInput = {
        ...input(),
        assertActive: async () => {
          throw new Error("No authority needed for receipt-only confirmation");
        },
      };
      expect(await service().acquireDesiredRendition(recoveryInput)).toMatchObject({
        status: "fulfilled",
        fulfilledTracks: 1,
      });
      expect(await db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual(
        beforeRecovery
      );
      expect(calls).toEqual(requests);
      const proof = { ...input(), transferId: result.transferId! };
      expect(await service().verifyDesiredRenditionAcquisition(proof)).toBe(true);
      expect(
        await service().verifyDesiredRenditionAcquisition({
          ...proof,
          executionJobId: randomUUID(),
        })
      ).toBe(false);
      await writeFile(files[0]!.path, Buffer.from("changed completed content"));
      expect(await service().verifyDesiredRenditionAcquisition(proof)).toBe(false);
      expect(calls).toEqual(requests);
    }
  );
  it("does not contact the provider when current mutation or acquisition authority is denied", async () => {
    denied = true;
    expect(await service().acquireDesiredRendition(input())).toMatchObject({
      status: "blocked",
      fulfilledTracks: 0,
    });
    expect(calls).toEqual([]);
  });
  it.each(["imported", "completed", "needs_review"])(
    "acquires the next track after proven %s history",
    async (state) => {
      const first = await service().acquireDesiredRendition(input());
      expect(first).toMatchObject({ status: "fulfilled" });
      await db
        .updateTable("soulseek_transfers")
        .set({ state })
        .where("id", "=", first.transferId!)
        .execute();
      binding = await captureMusicDesiredRenditionBinding(db, {
        target: binding.target,
        preparedBinding: binding.preparedBinding,
        track: binding.preparedBinding.tracks.find((t) => t.trackNumber === 2)!,
      });
      jobId = randomUUID();
      remote = "@@/Desired album/02 Second track.mp3";
      expect(await service().acquireDesiredRendition(input())).toMatchObject({
        status: "fulfilled",
        fulfilledTracks: 1,
      });
      expect(
        await db.selectFrom("music_representation_files").select("track_id").execute()
      ).toHaveLength(2);
      expect(calls.filter((c) => c === "POST /api/v0/transfers/downloads/batches")).toHaveLength(2);
    }
  );
  it("recovers an accepted batch after acknowledgement loss without a second download", async () => {
    loseAcknowledgement = true;
    expect(await service().acquireDesiredRendition(input())).toMatchObject({
      status: "fulfilled",
      fulfilledTracks: 1,
    });
    expect(calls.filter((c) => c === "POST /api/v0/transfers/downloads/batches")).toHaveLength(1);
    expect(await db.selectFrom("music_representation_files").select("track_id").execute()).toEqual([
      { track_id: binding.track.id },
    ]);
    expect(await readFile(source)).toEqual(bytes);
  });
  it.each(["intent", "ownership", "mapping", "bytes"])(
    "refuses next-track dispatch when prior %s proof changes inside admission",
    async (kind) => {
      const first = await service().acquireDesiredRendition(input());
      expect(first.status).toBe("fulfilled");
      await db
        .updateTable("soulseek_transfers")
        .set({ state: "imported" })
        .where("id", "=", first.transferId!)
        .execute();
      const asset = await db.selectFrom("file_assets").selectAll().executeTakeFirstOrThrow();
      const priorTrack = binding.track.id;
      binding = await captureMusicDesiredRenditionBinding(db, {
        target: binding.target,
        preparedBinding: binding.preparedBinding,
        track: binding.preparedBinding.tracks.find((t) => t.trackNumber === 2)!,
      });
      const before = calls.filter((c) => c === "POST /api/v0/transfers/downloads/batches").length;
      const manager = new SoulseekTransferManager(
        db,
        new SlskdDownloadExecutor(
          new SlskdClient(provider(), {
            baseUrl: "http://fixture.invalid",
            getApiKey: async () => "synthetic-only",
          })
        )
      );
      let changed = false;
      await manager
        .startDesiredRendition({
          resourceRef: `music-rendition-desired:${binding.target.representationId}`,
          albumIdentityId: binding.target.albumIdentityId,
          binding: binding.preparedBinding,
          desiredBinding: binding,
          correlationId: `music-rendition-desired-job:${randomUUID()}`,
          candidate: {
            id: "second",
            username: "synthetic-peer",
            online: true,
            hasFreeUploadSlot: true,
            uploadSpeed: 5_000_000,
            queueLength: 0,
            folder: "@@/Desired album",
            files: [
              {
                filename: "@@/Desired album/02 Second track.mp3",
                sizeBytes: bytes.length,
                extension: "mp3",
              },
            ],
            totalSizeBytes: bytes.length,
            audioFileCount: 1,
            observedAt: new Date().toISOString(),
          },
          assertActive: async () => {},
          authorizeDownload: async () => mintTestCapability("ACQUISITION", "test.next-track"),
          authorizeMutate: async (trx) => {
            if (!changed && trx.isTransaction) {
              changed = true;
              if (kind === "intent")
                await trx
                  .updateTable("music_import_fulfillments")
                  .set({ completed_at: null })
                  .where("transfer_id", "=", first.transferId!)
                  .execute();
              else if (kind === "ownership")
                await trx
                  .updateTable("ownership_claims")
                  .set({ active: 0 })
                  .where("owner_ref", "=", asset.id)
                  .execute();
              else if (kind === "mapping")
                await trx
                  .deleteFrom("music_representation_files")
                  .where("track_id", "=", priorTrack)
                  .execute();
              else await writeFile(asset.path, Buffer.from("changed prior completed bytes"));
            }
            return mintTestCapability("DB_MUTATE", "test.next-track");
          },
        })
        .catch(() => undefined);
      expect(changed).toBe(true);
      expect(calls.filter((c) => c === "POST /api/v0/transfers/downloads/batches")).toHaveLength(
        before
      );
    }
  );
  it("does not invoke effect callbacks after the importer commits its completion proof", async () => {
    let postImportCallbacks = 0;
    mutationHook = async (connection) => {
      const completed = await connection
        .selectFrom("music_import_fulfillments")
        .select("plan_id")
        .where("status", "=", "completed")
        .executeTakeFirst();
      if (completed) {
        postImportCallbacks++;
        throw new Error("Must not invoke effect callback after proof");
      }
    };
    expect(await service().acquireDesiredRendition(input())).toMatchObject({
      status: "fulfilled",
      fulfilledTracks: 1,
    });
    expect(postImportCallbacks).toBe(0);
  });
  it("does not dispatch after desired policy changes during search", async () => {
    searchHook = async () => {
      await new PolicyRepository(db).setFields(
        { scopeType: "library", scopeId: binding.root.id },
        { minFormatTier: "lossless" }
      );
    };
    expect(await service().acquireDesiredRendition(input())).toMatchObject({
      status: "blocked",
      fulfilledTracks: 0,
    });
    expect(calls.some((c) => c === "POST /api/v0/transfers/downloads/batches")).toBe(false);
    expect(await db.selectFrom("soulseek_transfers").select("id").execute()).toEqual([]);
  });
  it("runs the registered durable job through HTTP download, import, receipt proof and lease release", async () => {
    const http = provider();
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => {
        body += String(chunk);
      });
      req.on("end", () => {
        void http
          .request(`http://fixture.invalid${req.url}`, {
            method: req.method === "POST" ? "POST" : "GET",
            body,
          })
          .then((response) => {
            res.writeHead(response.statusCode, { "content-type": "application/json" });
            res.end(response.body);
          })
          .catch(() => {
            res.writeHead(500);
            res.end("{}");
          });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    await db
      .updateTable("integrations")
      .set({
        settings: JSON.stringify({
          url: `http://127.0.0.1:${address.port}`,
          apiKey: "synthetic-only",
          pathMappings: [
            {
              remotePrefix: path.join(temp, "downloads"),
              localPrefix: path.join(temp, "downloads"),
            },
          ],
        }),
      })
      .execute();
    const runtime = createRuntime(db, {
      dataDir: temp,
      pollMs: 10,
      appConfig: { allowPrivateHosts: ["127.0.0.1"] },
      ffprobeRunner: async () =>
        JSON.stringify({
          format: { format_name: "mp3", duration: String(binding.track.durationSeconds) },
          streams: [{ codec_type: "audio", codec_name: "mp3", channels: 2 }],
        }),
    });
    try {
      const actorUserId = randomUUID(),
        now = new Date().toISOString();
      await db
        .insertInto("users")
        .values({
          id: actorUserId,
          username: "synthetic-admin",
          password_hash: "not-login",
          role: "admin",
          disabled_at: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
      const queued = await enqueueMusicRenditionDesiredAcquisition(
        db,
        {
          ...runtime,
          authorizeAcquisition: async () => mintTestCapability("ACQUISITION", "test.enqueue"),
        },
        {
          version: 2,
          actorUserId,
          target: binding.target,
          trackId: binding.track.id,
          expectedPreparedRevision: binding.preparedBinding.revision,
          expectedDesiredRevision: binding.revision,
        },
        "desired-e2e"
      );
      await runtime.start();
      const deadline = Date.now() + 25_000;
      let job = await runtime.engine.get(queued.id);
      while (job && ["queued", "running"].includes(job.status) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        job = await runtime.engine.get(queued.id);
      }
      expect(job?.status, job?.error ?? "missing job").toBe("succeeded");
      expect(JSON.parse(job!.result!)).toMatchObject({ status: "fulfilled", fulfilledTracks: 1 });
      expect(
        await db.selectFrom("music_representation_files").select("track_id").execute()
      ).toEqual([{ track_id: binding.track.id }]);
      expect(await readFile(source)).toEqual(bytes);
      expect(calls.filter((c) => c === "POST /api/v0/transfers/downloads/batches")).toHaveLength(1);
      let leases = await db
        .selectFrom("resource_leases")
        .selectAll()
        .where("job_id", "=", queued.id)
        .execute();
      const leaseDeadline = Date.now() + 5000;
      while (leases.some((lease) => lease.released_at === null) && Date.now() < leaseDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        leases = await db
          .selectFrom("resource_leases")
          .selectAll()
          .where("job_id", "=", queued.id)
          .execute();
      }
      expect(leases).toHaveLength(1);
      expect(leases[0]!.released_at).not.toBeNull();
      expect(job!.lease_expires_at).toBeNull();
      const persistedResult = JSON.parse(job!.result!);
      expect(persistedResult.executionProof).toMatchObject({
        version: 1,
        transferId: persistedResult.transferId,
        trackId: binding.track.id,
        preparedRevision: binding.preparedBinding.revision,
        desiredRevision: binding.revision,
        executionGeneration: job!.execution_generation,
      });
      const completedEvents = await db
        .selectFrom("events")
        .selectAll()
        .where("job_id", "=", queued.id)
        .where("type", "=", "music.rendition.desired.fulfilled")
        .execute();
      expect(completedEvents).toHaveLength(1);
      expect(JSON.parse(completedEvents[0]!.payload).result).toEqual(persistedResult);
      expect(await inspectMusicRenditionDesiredPendingHistory(db, binding.target)).toMatchObject({
        settled: true,
        transferCount: 1,
        jobCount: 1,
        leaseCount: 1,
        blockers: [],
      });
      const blockersAfter = async (
        mutate: () => Promise<unknown>,
        restore: () => Promise<unknown>
      ) => {
        await mutate();
        try {
          return (await inspectMusicRenditionDesiredPendingHistory(db, binding.target)).blockers;
        } finally {
          await restore();
        }
      };
      const storedLease = leases[0]!;
      expect(
        await blockersAfter(
          () =>
            db
              .updateTable("jobs")
              .set({ result: JSON.stringify({ ...persistedResult, winnerUsername: "other-peer" }) })
              .where("id", "=", queued.id)
              .execute(),
          () =>
            db
              .updateTable("jobs")
              .set({ result: job!.result })
              .where("id", "=", queued.id)
              .execute()
        )
      ).toContain("desired_job_receipt_requires_review");
      expect(
        await blockersAfter(
          () => db.deleteFrom("resource_leases").where("id", "=", storedLease.id).execute(),
          () => db.insertInto("resource_leases").values(storedLease).execute()
        )
      ).toContain("desired_job_resource_lease_requires_review");
      expect(
        await blockersAfter(
          () =>
            db
              .updateTable("resource_leases")
              .set({ released_at: null })
              .where("id", "=", storedLease.id)
              .execute(),
          () =>
            db
              .updateTable("resource_leases")
              .set({ released_at: storedLease.released_at })
              .where("id", "=", storedLease.id)
              .execute()
        )
      ).toContain("retained_resource_lease");
      expect(await inspectMusicRenditionDesiredPendingHistory(db, binding.target)).toMatchObject({
        settled: true,
        blockers: [],
      });
      const requests = [...calls];
      await runtime.engine.stop();
      // Synthetic recovery boundary: the import committed, while the durable job outcome was lost.
      await db
        .updateTable("jobs")
        .set({
          status: "queued",
          attempt: 0,
          result: null,
          error: null,
          finished_at: null,
          started_at: null,
          worker_id: null,
          lease_expires_at: null,
          heartbeat_at: null,
          run_at: new Date().toISOString(),
        })
        .where("id", "=", queued.id)
        .execute();
      await runtime.engine.start();
      const recoveryDeadline = Date.now() + 25_000;
      let recovered = await runtime.engine.get(queued.id);
      while (
        recovered &&
        ["queued", "running"].includes(recovered.status) &&
        Date.now() < recoveryDeadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        recovered = await runtime.engine.get(queued.id);
      }
      expect(recovered?.status, recovered?.error ?? "missing recovered job").toBe("succeeded");
      expect(recovered!.execution_generation).toBe(job!.execution_generation + 1);
      expect(JSON.parse(recovered!.result!)).toMatchObject({
        status: "fulfilled",
        fulfilledTracks: 1,
      });
      expect(calls).toEqual(requests);
      expect(await db.selectFrom("music_representation_files").selectAll().execute()).toHaveLength(
        1
      );
      expect(await db.selectFrom("file_assets").selectAll().execute()).toHaveLength(1);
      const firstSource = source;
      binding = await captureMusicDesiredRenditionBinding(db, {
        target: binding.target,
        preparedBinding: binding.preparedBinding,
        track: binding.preparedBinding.tracks.find((track) => track.trackNumber === 2)!,
      });
      remote = "@@/Desired album/02 Second track.mp3";
      const next = await enqueueMusicRenditionDesiredAcquisition(
        db,
        {
          ...runtime,
          authorizeAcquisition: async () => mintTestCapability("ACQUISITION", "test.enqueue"),
        },
        {
          version: 2,
          actorUserId,
          target: binding.target,
          trackId: binding.track.id,
          expectedPreparedRevision: binding.preparedBinding.revision,
          expectedDesiredRevision: binding.revision,
        },
        "desired-next-e2e"
      );
      const nextDeadline = Date.now() + 25_000;
      let nextJob = await runtime.engine.get(next.id);
      while (
        nextJob &&
        ["queued", "running"].includes(nextJob.status) &&
        Date.now() < nextDeadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        nextJob = await runtime.engine.get(next.id);
      }
      expect(nextJob?.status, nextJob?.error ?? "missing next job").toBe("succeeded");
      expect(JSON.parse(nextJob!.result!)).toMatchObject({
        status: "fulfilled",
        fulfilledTracks: 1,
        executionProof: {
          trackId: binding.track.id,
          executionGeneration: nextJob!.execution_generation,
        },
      });
      expect(await db.selectFrom("music_representation_files").selectAll().execute()).toHaveLength(
        2
      );
      expect(await db.selectFrom("file_assets").selectAll().execute()).toHaveLength(2);
      expect(
        calls.filter((call) => call === "POST /api/v0/transfers/downloads/batches")
      ).toHaveLength(2);
      expect(await readFile(firstSource)).toEqual(bytes);
      expect(await readFile(source)).toEqual(bytes);
    } finally {
      await runtime.stop();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
  }, 90_000);
});
