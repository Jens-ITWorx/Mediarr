import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { sql, type Db } from "@mediarr/database";
import { IdentityRepository, MusicRepository, PolicyRepository } from "@mediarr/domain";
import { EventLog, JobEngine } from "@mediarr/jobs";
import { MetadataOrchestrator } from "@mediarr/metadata";
import { mintTestCapability } from "@mediarr/effects/testing";
import type { EffectCapability } from "@mediarr/effects";
import { RemotePathMapper, captureTargetContainment } from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import {
  captureMusicImportBinding,
  readMusicQualityPolicy,
  SoulseekMusicImport,
  SoulseekTransferManager,
  type MusicFulfillmentPayload,
} from "@mediarr/soulseek";
import { readMusicRecoveryPage, recoverMusicImport } from "./services/musicImportRecovery.js";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { SoulseekService } from "./services/soulseek.js";
import { applyMusicMetadataProposal, executeMusicMetadataRefresh, getMusicMetadataProposal, getMusicMetadataRefresh, queueMusicMetadataRefresh } from "./services/musicMetadataRefresh.js";

describe.each(await testDialects())("Music operator recovery [$name]", ({ name, create }) => {
  let ctx: TestDbContext;
  let temp: string;
  let root: string;
  let albumId: string;
  let transferId: string;
  let actorUserId: string;
  let planId: string;
  const grant = (): Promise<EffectCapability | null> =>
    mintTestCapability("DB_MUTATE", "test.music-recovery");
  const runtime = { authorizeDatabaseMutation: vi.fn(grant), events: null as unknown as EventLog };
  beforeEach(async () => {
    ctx = await create();
    temp = await mkdtemp(path.join(tmpdir(), "mediarr-music-review-"));
    root = path.join(temp, "library");
    const db = ctx.handle.db;
    runtime.events = new EventLog(db);
    runtime.authorizeDatabaseMutation.mockReset().mockImplementation(grant);
    actorUserId = randomUUID();
    const now = new Date().toISOString();
    await db
      .insertInto("users")
      .values({
        id: actorUserId,
        username: actorUserId,
        password_hash: "unused",
        role: "admin",
        created_at: now,
        updated_at: now,
        disabled_at: null,
      })
      .execute();
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Fixture artist" });
    ({ albumId } = await music.addAlbum(artist, {
      title: "Fixture album",
      tracks: [{ disc: 1, track: 1, title: "First", durationSeconds: 60 }],
    }));
    transferId = randomUUID();
    await new IdentityRepository(db).setExternalAlias(albumId, {
      provider: "musicbrainz", namespace: "album", value: "11111111-1111-4111-8111-111111111111",
    });
    const binding = await captureMusicImportBinding(db, albumId);
    const qualityPolicy = await readMusicQualityPolicy(db, binding);
    await db
      .insertInto("soulseek_transfers")
      .values({
        id: transferId,
        album_identity_id: albumId,
        resource_ref: `album:${albumId}`,
        snapshot_id: null,
        username: "private-peer",
        candidate: JSON.stringify({
          version: 2,
          candidate: { username: "private-peer", files: [] },
          batchId: randomUUID(),
          destination: "batch",
          binding,
          qualityPolicy,
          policy: { requireLossless: true, preserveSource: false, allowUpgrade: false },
        }),
        state: "needs_review",
        completed_path: "batch",
        error: "fixture",
        correlation_id: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const downloads = path.join(temp, "downloads");
    await mkdir(path.join(downloads, "batch"), { recursive: true });
    await writeFile(path.join(downloads, "batch", "01 First.flac"), "fixture bytes");
    const importer = new SoulseekMusicImport(db, {
      musicLibraryRoot: root,
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      pathMapper: new RemotePathMapper([{ remotePrefix: downloads, localPrefix: downloads }]),
      ffprobeRunner: async () =>
        JSON.stringify({
          format: { format_name: "flac", duration: "60" },
          streams: [{ codec_type: "audio", codec_name: "flac", channels: 2 }],
        }),
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: async (trx?: Db) => {
        if (
          trx?.isTransaction &&
          (await trx
            .selectFrom("import_plans")
            .select("id")
            .where("status", "=", "completed")
            .executeTakeFirst())
        )
          return null;
        return grant();
      },
    });
    expect(
      (
        await importer.importAlbumTransfer({
          transferId,
          albumIdentityId: albumId,
          resourceRef: `album:${albumId}`,
          binding,
          qualityPolicy,
          completedPath: "batch",
          policy: { requireLossless: true },
        })
      ).status
    ).toBe("needs_review");
    planId = (
      await db.selectFrom("music_import_fulfillments").select("plan_id").executeTakeFirstOrThrow()
    ).plan_id;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx.cleanup();
    await rm(temp, { recursive: true, force: true });
  });
  const page = () =>
    readMusicRecoveryPage(ctx.handle.db, root, transferId, { offset: 0, limit: 25 });
  it("keeps completed receipt-backed metadata recovery available after quality drift", async () => {
    await new PolicyRepository(ctx.handle.db).setFields({ scopeType: "domain", scopeId: "music" }, { requireComplete: false });
    const evidence = await page();
    const plan = evidence.plans.find((entry) => entry.planId === planId)!;
    expect(plan.recoverable).toBe(true);
    await expect(recover(plan.revision!)).resolves.toMatchObject({ status: "completed" });
  });
  it.each(["changed", "missing", "artist-changed"])("automatically recovers only completed metadata with %s quality evidence", async (change) => {
    const db = ctx.handle.db;
    if (change === "changed") await new PolicyRepository(db).setFields({ scopeType: "domain", scopeId: "music" }, { requireComplete: false });
    else if (change === "artist-changed") {
      const album = await db.selectFrom("album_groups").select("artist_identity_id").where("identity_id", "=", albumId).executeTakeFirstOrThrow();
      await new PolicyRepository(db).setFields({ scopeType: "source", scopeId: `artist:${album.artist_identity_id}` }, { requireComplete: false });
    }
    else {
      const row = await db.selectFrom("soulseek_transfers").select("candidate").where("id", "=", transferId).executeTakeFirstOrThrow();
      const envelope = JSON.parse(row.candidate);
      delete envelope.qualityPolicy;
      await db.updateTable("soulseek_transfers").set({ candidate: JSON.stringify(envelope) }).where("id", "=", transferId).execute();
    }
    expect(await db.selectFrom("track_file_mappings").selectAll().execute()).toEqual([]);
    const mapper = vi.fn(async () => { throw new Error("must not inspect a new source"); });
    const write = vi.fn(async () => { throw new Error("must not write files"); });
    const probe = vi.fn(async () => { throw new Error("must not probe media"); });
    const poll = vi.fn(async () => { throw new Error("must not contact slskd"); });
    const importer = new SoulseekMusicImport(db, {
      musicLibraryRoot: root,
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      pathMapper: { toContainedRelative: mapper },
      authorizeMutate: grant,
      authorizeWrite: write,
      ffprobeRunner: probe,
    });
    const manager = new SoulseekTransferManager(db, { poll } as never);
    expect((await manager.pollOnce(transferId, importer)).state).toBe("needs_review");
    expect(await db.selectFrom("track_file_mappings").selectAll().execute()).toHaveLength(1);
    expect((await db.selectFrom("music_import_fulfillments").select("status").where("plan_id", "=", planId).executeTakeFirstOrThrow()).status).toBe("completed");
    for (const effect of [mapper, write, probe, poll]) expect(effect).not.toHaveBeenCalled();
  });
  it.each(["domain", "artist", "album-title", "album-year", "provider-refresh"] as const)("recovers completed metadata through the product service despite %s drift and offline slskd", async (scope) => {
    const db = ctx.handle.db;
    const album = await db.selectFrom("album_groups").select("artist_identity_id").where("identity_id", "=", albumId).executeTakeFirstOrThrow();
    if (scope === "provider-refresh") {
      await recover(await revision());
      const aliases = await db.selectFrom("external_aliases").selectAll().execute();
      const metadata = new MetadataOrchestrator(db);
      metadata.register({ key: "musicbrainz", domains: ["music"], fetch: async () => ({
        fields: { title: "Provider refreshed album", year: 2002 },
        aliases: [{ namespace: "music", value: "11111111-1111-4111-8111-111111111111" }],
      }) });
      const refreshRuntime = { metadata, events: runtime.events,
        authorizeDatabaseMutation: (_trx: Db, op: string) => mintTestCapability("DB_MUTATE", op) };
      const target = { albumId, actorUserId, correlationId: "fixture-refresh" };
      const view = await getMusicMetadataRefresh(db, refreshRuntime, target);
      const queued = await queueMusicMetadataRefresh(db, refreshRuntime, { ...target, expectedRevision: view.revision });
      const engine = new JobEngine(db, { pollMs: 20 });
      engine.registerHandler("music.metadata-review", (job) => executeMusicMetadataRefresh(db, refreshRuntime, job));
      try {
        await engine.start();
        await vi.waitFor(async () => expect((await engine.get(queued.jobId))?.status).toBe("succeeded"), { timeout: 10_000, interval: 20 });
      } finally { await engine.stop(); }
      const proposal = await getMusicMetadataProposal(db, refreshRuntime, { ...target, jobId: queued.jobId });
      const applied = await applyMusicMetadataProposal(db, refreshRuntime, { ...target, jobId: queued.jobId, expectedRevision: proposal.revision });
      expect(applied.metadata).toMatchObject({ title: "Provider refreshed album", year: 2002 });
      expect(await db.selectFrom("external_aliases").selectAll().execute()).toEqual(aliases);
    } else if (scope === "album-title" || scope === "album-year") {
      await recover(await revision());
      await db.updateTable("album_groups").set(scope === "album-title"
        ? { title: "Reviewed album title" } : { release_year: 2002 }).where("identity_id", "=", albumId).execute();
    } else await new PolicyRepository(db).setFields(scope === "artist"
      ? { scopeType: "source", scopeId: `artist:${album.artist_identity_id}` }
      : { scopeType: "domain", scopeId: "music" }, { minFormatTier: "invalid" });
    const historical = await db.selectFrom("music_import_fulfillments").select("payload").where("plan_id", "=", planId).executeTakeFirstOrThrow();
    const now = new Date().toISOString();
    await db.insertInto("integrations").values({ id: randomUUID(), kind: "slskd", name: "fixture",
      settings: JSON.stringify({ url: "http://fixture.invalid", pathMappings: [{ remotePrefix: path.join(temp, "downloads"), localPrefix: path.join(temp, "downloads") }] }),
      enabled: 1, last_health: null, last_health_at: null, created_at: now, updated_at: now }).execute();
    let network = 0;
    const write = vi.fn(async () => { throw new Error("must not write files"); });
    const probe = vi.fn(async () => { throw new Error("must not probe media"); });
    const service = new SoulseekService(db, { request: async () => { network++; throw new Error("offline slskd"); } } as never, {
      musicLibraryRoot: root, authorizeMutate: grant,
      authorizeWrite: write,
      ffprobeRunner: probe,
    });
    expect(await service.acquireAlbum({ albumIdentityId: albumId, resourceRef: `album:${albumId}` })).toMatchObject({ status: "blocked", fulfilledTracks: 1 });
    expect(network).toBe(0);
    expect(write).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    expect(await db.selectFrom("track_file_mappings").selectAll().execute()).toHaveLength(1);
    expect((await db.selectFrom("music_import_fulfillments").select("payload").where("plan_id", "=", planId).executeTakeFirstOrThrow()).payload).toBe(historical.payload);
  });
  const recover = (expectedRevision: string) =>
    recoverMusicImport(ctx.handle.db, runtime, root, {
      transferId,
      planId,
      expectedRevision,
      actorUserId,
      correlationId: "fixture",
    });
  const revision = async () => (await page()).plans[0]!.revision!;

  it("reviews bounded public evidence and completes metadata only, leaving the transfer held", async () => {
    const before = await page();
    expect(before.plans[0]).toMatchObject({
      planId,
      recoverable: true,
      trackTitle: "First",
      fileName: "1-01 - First.flac",
    });
    expect(JSON.stringify(before)).not.toContain(temp);
    expect(JSON.stringify(before)).not.toContain("private-peer");
    const result = await recover(before.plans[0]!.revision!);
    expect(result).toMatchObject({
      status: "completed",
      transferState: "needs_review",
      remainingPending: 0,
      transferId,
      planId,
    });
    const asset = await ctx.handle.db
      .selectFrom("file_assets")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(result.fileAssetId).toBe(asset.id);
    expect(await readFile(asset.path, "utf8")).toBe("fixture bytes");
    expect(await ctx.handle.db.selectFrom("import_plans").select("id").execute()).toHaveLength(1);
    expect(
      await ctx.handle.db
        .selectFrom("events")
        .select("id")
        .where("type", "=", "music.import.recovered")
        .execute()
    ).toHaveLength(1);
    await expect(recover(before.plans[0]!.revision!)).rejects.toThrow();
  });

  for (const change of ["transfer", "intent", "journal", "edition", "transfer-state"] as const) {
    it(`rejects stale ${change} evidence without canonical writes`, async () => {
      const token = await revision();
      const db = ctx.handle.db;
      if (change === "transfer")
        await db.updateTable("soulseek_transfers").set({ completed_path: "different" }).execute();
      if (change === "intent")
        await db.updateTable("music_import_fulfillments").set({ payload: "{}" }).execute();
      if (change === "journal")
        await db.updateTable("import_plans").set({ status: "failed" }).execute();
      if (change === "edition") await db.updateTable("tracks").set({ title: "Changed" }).execute();
      if (change === "transfer-state")
        await db.updateTable("soulseek_transfers").set({ state: "imported" }).execute();
      await expect(recover(token)).rejects.toThrow();
      expect(await db.selectFrom("file_assets").select("id").execute()).toEqual([]);
    });
  }

  it("refuses legacy, incomplete and oversized evidence in a readable list", async () => {
    await ctx.handle.db.updateTable("soulseek_transfers").set({ candidate: "{}" }).execute();
    expect((await page()).plans[0]).toMatchObject({ recoverable: false, revision: null });
    await ctx.handle.db
      .updateTable("music_import_fulfillments")
      .set({ payload: "x".repeat(8_000_001) })
      .execute();
    expect((await page()).plans[0]).toMatchObject({ recoverable: false, revision: null });
  });

  for (const field of ["candidate", "payload", "plan", "expected"] as const) {
    it(`filters oversized ${field} evidence before it reaches the driver result`, async () => {
      const db = ctx.handle.db;
      const oversized = "x".repeat(field === "expected" ? 64_001 : 8_000_001);
      if (field === "candidate")
        await db.updateTable("soulseek_transfers").set({ candidate: oversized }).execute();
      if (field === "payload")
        await db.updateTable("music_import_fulfillments").set({ payload: oversized }).execute();
      if (field === "plan") await db.updateTable("import_plans").set({ plan: oversized }).execute();
      if (field === "expected")
        await db.updateTable("file_operations").set({ expected: oversized }).execute();
      let hydratedOversized = false;
      const observed = db.withPlugin({
        transformQuery({ node }) {
          return node;
        },
        async transformResult({ result }) {
          hydratedOversized ||= result.rows.some(
            (row) => (row as Record<string, unknown>)[field] === oversized
          );
          return result;
        },
      });
      const result = await readMusicRecoveryPage(observed, root, transferId, {
        offset: 0,
        limit: 25,
      });
      expect(result.plans[0]).toMatchObject({ recoverable: false, revision: null });
      expect(hydratedOversized).toBe(false);
    });
  }

  it("rolls metadata back when the durable manual audit fails", async () => {
    const token = await revision();
    if (name === "sqlite") {
      await sql`create trigger fail_music_audit before insert on events when new.type = 'music.import.recovered' begin select raise(abort, 'fixture audit failure'); end`.execute(
        ctx.handle.db
      );
    } else {
      await sql`create function fail_music_audit() returns trigger language plpgsql as $$ begin raise exception 'fixture audit failure'; end $$`.execute(
        ctx.handle.db
      );
      await sql`create trigger fail_music_audit before insert on events for each row when (new.type = 'music.import.recovered') execute function fail_music_audit()`.execute(
        ctx.handle.db
      );
    }
    await expect(recover(token)).rejects.toThrow("fixture audit failure");
    expect(await ctx.handle.db.selectFrom("file_assets").select("id").execute()).toEqual([]);
    expect((await page()).plans[0]!.status).toBe("pending");
  });

  it("does not omit an oversized extra operation from the reviewed journal proof", async () => {
    const token = await revision();
    const db = ctx.handle.db;
    const first = await db
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", planId)
      .executeTakeFirstOrThrow();
    await db
      .insertInto("file_operations")
      .values({
        ...first,
        id: randomUUID(),
        step_index: 999,
        state: "pending",
        attempt: 0,
        expected: "x".repeat(64_001),
        started_at: null,
        finished_at: null,
      })
      .execute();
    expect((await page()).plans[0]).toMatchObject({ recoverable: false, revision: null });
    await expect(recover(token)).rejects.toThrow();
    expect(await db.selectFrom("file_assets").select("id").execute()).toEqual([]);
  });

  it("redacts credential-shaped labels consistently in preview and acknowledgement", async () => {
    const db = ctx.handle.db;
    await db
      .updateTable("tracks")
      .set({
        title:
          "https://user:fixture-pass@example.test/a?token=fixture-token Bearer fixture-authorization",
      })
      .execute();
    const binding = await captureMusicImportBinding(db, albumId);
    const transfer = await db
      .selectFrom("soulseek_transfers")
      .select("candidate")
      .executeTakeFirstOrThrow();
    await db
      .updateTable("soulseek_transfers")
      .set({ candidate: JSON.stringify({ ...JSON.parse(transfer.candidate), binding }) })
      .execute();
    const intent = await db
      .selectFrom("music_import_fulfillments")
      .select("payload")
      .executeTakeFirstOrThrow();
    const payload = JSON.parse(intent.payload) as MusicFulfillmentPayload;
    const previousTarget = payload.fulfillment.file;
    const target = path.join(path.dirname(previousTarget), "01 token=fixture-marker.flac");
    await rename(previousTarget, target);
    payload.binding = binding;
    payload.fulfillment.file = target;
    payload.containment = await captureTargetContainment(root, target);
    await db
      .updateTable("music_import_fulfillments")
      .set({ payload: JSON.stringify(payload) })
      .execute();
    const journal = await db.selectFrom("import_plans").select("plan").executeTakeFirstOrThrow();
    const plan = JSON.parse(journal.plan);
    plan.files[0].targetPath = target;
    await db
      .updateTable("import_plans")
      .set({ plan: JSON.stringify(plan) })
      .execute();
    await db
      .updateTable("file_operations")
      .set({ target_path: target })
      .where("target_path", "=", previousTarget)
      .execute();
    const reviewed = await page();
    expect(reviewed.plans[0]!.recoverable).toBe(true);
    for (const secret of [
      "fixture-pass",
      "fixture-token",
      "fixture-authorization",
      "fixture-marker",
    ])
      expect(JSON.stringify(reviewed)).not.toContain(secret);
    const result = await recover(reviewed.plans[0]!.revision!);
    expect(result.fileName).toBe(reviewed.plans[0]!.fileName);
    expect(JSON.stringify(result)).not.toContain("fixture-marker");
  });

  for (const table of ["import_plans", "file_operations"] as const) {
    it(`bounds stored ${table} diagnostic text before hydration`, async () => {
      const oversized = "x".repeat(64_001);
      await ctx.handle.db.updateTable(table).set({ error: oversized }).execute();
      let hydrated = false;
      const observed = ctx.handle.db.withPlugin({
        transformQuery({ node }) {
          return node;
        },
        async transformResult({ result }) {
          hydrated ||= result.rows.some((row) => (row as { error?: unknown }).error === oversized);
          return result;
        },
      });
      expect(
        (await readMusicRecoveryPage(observed, root, transferId, { offset: 0, limit: 25 }))
          .plans[0]!.recoverable
      ).toBe(false);
      expect(hydrated).toBe(false);
    });
  }

  it("rejects current role or mode revocation", async () => {
    const token = await revision();
    await ctx.handle.db.updateTable("users").set({ role: "user" }).execute();
    await expect(recover(token)).rejects.toThrow();
    await ctx.handle.db.updateTable("users").set({ role: "admin" }).execute();
    runtime.authorizeDatabaseMutation.mockResolvedValue(null);
    await expect(recover(token)).rejects.toThrow();
  });

  it("does not undo committed recovery when notification publication fails", async () => {
    vi.spyOn(runtime.events, "publishCommitted").mockRejectedValue(new Error("fixture publish"));
    expect((await recover(await revision())).status).toBe("completed");
  });

  it("concurrent confirmations create one canonical mapping and one durable audit", async () => {
    const token = await revision();
    const results = await Promise.allSettled([recover(token), recover(token)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await ctx.handle.db.selectFrom("file_assets").select("id").execute()).toHaveLength(1);
    expect(
      await ctx.handle.db.selectFrom("track_file_mappings").select("track_id").execute()
    ).toHaveLength(1);
    expect(
      await ctx.handle.db
        .selectFrom("events")
        .select("id")
        .where("type", "=", "music.import.recovered")
        .execute()
    ).toHaveLength(1);
  });

  it("rechecks the reviewed transfer inside admission after physical verification", async () => {
    const token = await revision();
    let calls = 0;
    runtime.authorizeDatabaseMutation.mockImplementation(async () => {
      if (++calls === 3)
        await ctx.handle.db
          .updateTable("soulseek_transfers")
          .set({ completed_path: "changed-during-verification" })
          .execute();
      return grant();
    });
    await expect(recover(token)).rejects.toThrow();
    expect(await ctx.handle.db.selectFrom("file_assets").select("id").execute()).toEqual([]);
  });

  it("rechecks actor authority after physical verification", async () => {
    const token = await revision();
    let calls = 0;
    runtime.authorizeDatabaseMutation.mockImplementation(async () => {
      if (++calls === 3) await ctx.handle.db.updateTable("users").set({ role: "user" }).execute();
      return grant();
    });
    await expect(recover(token)).rejects.toThrow("Administrator");
    expect(await ctx.handle.db.selectFrom("file_assets").select("id").execute()).toEqual([]);
  });

  it("does not trust a completed journal when the placed bytes changed", async () => {
    const token = await revision();
    const intent = await ctx.handle.db
      .selectFrom("music_import_fulfillments")
      .select("payload")
      .executeTakeFirstOrThrow();
    await writeFile(
      (JSON.parse(intent.payload) as { fulfillment: { file: string } }).fulfillment.file,
      "changed bytes"
    );
    await expect(recover(token)).rejects.toThrow();
    expect(await ctx.handle.db.selectFrom("file_assets").select("id").execute()).toEqual([]);
  });

  it("rejects incomplete journals and pages stably without leaking evidence", async () => {
    await ctx.handle.db.updateTable("import_plans").set({ status: "failed" }).execute();
    expect((await page()).plans[0]).toMatchObject({
      recoverable: false,
      revision: null,
      journalStatus: "failed",
    });
    expect(
      await readMusicRecoveryPage(ctx.handle.db, root, transferId, { offset: 1, limit: 25 })
    ).toMatchObject({ plans: [], page: { total: 1, hasMore: false } });
  });

  it("uses real API authentication, role, strict revision and runtime guards", async () => {
    const db = ctx.handle.db;
    await db.deleteFrom("users").execute();
    const realRuntime = createRuntime(db, { dataDir: temp });
    vi.spyOn(realRuntime.soulseek, "musicLibraryRoot", "get").mockReturnValue(root);
    const app = await buildApp({
      config: loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: temp,
        MEDIARR_LOG_LEVEL: "error",
      }),
      dbHandle: ctx.handle,
      runtime: realRuntime,
      webDistDir: path.join(temp, "none"),
    });
    try {
      await app.ready();
      const url = `/api/v1/music/transfers/${transferId}/import-fulfillments`;
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" },
      });
      const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
      const headers = { cookie };
      const permission = vi
        .spyOn(realRuntime, "authorizeDatabaseMutation")
        .mockImplementation(grant);
      const response = await app.inject({ method: "GET", url, headers });
      expect(response.statusCode).toBe(200);
      expect(response.json().access).toEqual({ allowed: true, reason: null });
      const token = response.json().plans[0].revision as string;
      const post = (payload: unknown) =>
        app.inject({
          method: "POST",
          url: `${url}/${planId}/recover`,
          headers,
          payload: payload as object,
        });
      expect((await post({})).statusCode).toBe(400);
      expect((await post({ expectedRevision: token, resume: true })).statusCode).toBe(400);
      expect(
        (await app.inject({ method: "GET", url: `${url}?limit=26`, headers })).statusCode
      ).toBe(400);
      expect((await post({ expectedRevision: "0".repeat(64) })).statusCode).toBe(409);
      await db.updateTable("users").set({ role: "user" }).execute();
      expect((await app.inject({ method: "GET", url, headers })).json().access.allowed).toBe(false);
      expect((await post({ expectedRevision: token })).statusCode).toBe(403);
      await db.updateTable("users").set({ role: "admin" }).execute();
      permission.mockResolvedValue(null);
      expect((await app.inject({ method: "GET", url, headers })).json().access.allowed).toBe(false);
      expect((await post({ expectedRevision: token })).statusCode).toBe(503);
      permission.mockImplementation(grant);
      const completed = await post({ expectedRevision: token });
      expect(completed.statusCode).toBe(200);
      expect(completed.json()).toMatchObject({
        status: "completed",
        transferState: "needs_review",
        planId,
      });
      expect((await post({ expectedRevision: token })).statusCode).toBe(409);
    } finally {
      await realRuntime.stop();
      await app.close();
    }
  });
});
