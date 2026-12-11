import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { Db } from "@mediarr/database";
import {
  MusicRepository,
  PolicyRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import type { SafeHttpClient } from "@mediarr/networking";
import { captureMusicRenditionBinding } from "@mediarr/soulseek";
import { SoulseekService } from "./services/soulseek.js";
import {
  assertMusicRenditionAcquisitionAccess,
  type MusicRenditionAcquisitionRuntime,
} from "./services/musicRenditionAcquisition.js";

describe("internal slot-bound Soulseek runtime acquisition", () => {
  let ctx: TestDbContext;
  let target: { albumIdentityId: string; editionId: string; representationId: string };
  let calls: string[], filename: string, searchHook: (() => Promise<void>) | undefined;
  let keepDownloading: boolean;
  let applicationHook: (() => void) | undefined;
  let batches: Map<string, { filename: string; size: number }[]>;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    const music = new MusicRepository(db),
      artistId = await music.createArtist({ name: "Bound artist" });
    const album = await music.addAlbum(artistId, {
      title: "Bound album",
      tracks: [{ disc: 1, track: 1, title: "First track", durationSeconds: 60 }],
    });
    target = {
      albumIdentityId: album.albumId,
      editionId: album.editionId,
      representationId: randomUUID(),
    };
    const root = await new RootFolderRepository(db).create({
      domain: "music",
      path: "/disposable/runtime-flac",
      label: "FLAC",
    });
    const goal = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
    const profile = await new RepresentationProfileRepository(db).create({
      domain: "music",
      name: "Runtime variants",
      slots: [
        {
          key: "flac",
          label: "FLAC",
          rootFolderId: root,
          qualityProfileId: null,
          clientTag: "music-flac",
          required: true,
          audioTarget: goal,
        },
      ],
    });
    await db
      .insertInto("music_representations")
      .values({
        id: target.representationId,
        edition_id: target.editionId,
        profile_id: profile,
        root_folder_id: root,
        slot_key: "flac",
        audio_target: JSON.stringify(goal),
        configuration_revision: "a".repeat(64),
        status: "prepared",
        created_at: new Date().toISOString(),
      })
      .execute();
    const now = new Date().toISOString();
    await db
      .insertInto("integrations")
      .values({
        id: randomUUID(),
        kind: "slskd",
        name: "Fixture",
        settings: JSON.stringify({
          url: "http://fixture.invalid",
          apiKey: "fixture-only",
          pathMappings: [
            { remotePrefix: "/disposable/downloads", localPrefix: "/disposable/downloads" },
          ],
        }),
        enabled: 1,
        last_health: null,
        last_health_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    calls = [];
    filename = "@@/Bound album/01 First track.flac";
    searchHook = undefined;
    applicationHook = undefined;
    keepDownloading = false;
    batches = new Map();
  });
  afterEach(async () => ctx.cleanup());
  function service(allowMutate = true, db: Db = ctx.handle.db) {
    const http = {
      request: async (raw: string | URL, options?: { method?: string; body?: string }) => {
        const url = new URL(String(raw)),
          method = options?.method ?? "GET";
        calls.push(`${method} ${url.pathname}`);
        let body: unknown = {};
        if (url.pathname === "/api/v0/application") {
          applicationHook?.();
          body = { version: "0.26.0" };
        } else if (url.pathname === "/api/v0/searches") body = { id: "bound-search" };
        else if (url.pathname.startsWith("/api/v0/searches/")) {
          await searchHook?.();
          body = {
            isComplete: true,
            responses: [
              {
                username: "fixture-peer",
                hasFreeUploadSlot: true,
                uploadSpeed: 1_000_000,
                queueLength: 0,
                files: [{ filename, size: 1_000_000 }],
              },
            ],
          };
        } else if (url.pathname === "/api/v0/transfers/downloads/batches") {
          const request = JSON.parse(options?.body ?? "{}");
          batches.set(request.id, request.files);
          body = { batch: { id: request.id, transfers: [] }, failures: [] };
        } else if (url.pathname.startsWith("/api/v0/transfers/downloads/batches/"))
          body = {
            transfers: keepDownloading
              ? (batches.get(url.pathname.split("/").at(-1)!) ?? []).map((file) => ({
                  ...file,
                  state: "InProgress",
                  bytesTransferred: 1,
                }))
              : [],
          };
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
    return new SoulseekService(db, http, {
      musicLibraryRoot: "/must-not-use-legacy-root",
      authorizeMutate: async () =>
        allowMutate ? mintTestCapability("DB_MUTATE", "fixture.rendition") : null,
      pollMs: 1,
      maxPollMs: 25,
    });
  }
  const input = () => ({
    target,
    assertActive: async () => {},
    authorizeDownload: async () => mintTestCapability("ACQUISITION", "fixture.rendition"),
  });
  it("stops real legacy acquisition when desired settings appear during remote search", async () => {
    const db = ctx.handle.db;
    const actorUserId = randomUUID(),
      now = new Date().toISOString();
    await db
      .insertInto("users")
      .values({
        id: actorUserId,
        username: "desired-drift",
        password_hash: "fixture-not-login",
        role: "admin",
        disabled_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const core = service();
    const runtime: MusicRenditionAcquisitionRuntime = {
      authorizeDatabaseMutation: async () =>
        mintTestCapability("DB_MUTATE", "music.rendition.acquire"),
      authorizeAcquisition: async () =>
        mintTestCapability("ACQUISITION", "music.rendition.acquire"),
      soulseek: core,
      engine: {
        enqueueInTransaction: async () => {
          throw new Error("unexpected enqueue");
        },
      },
      events: { publishCommitted: async () => {} },
    };
    const binding = await captureMusicRenditionBinding(db, target);
    const payload = {
      version: 1 as const,
      actorUserId,
      target,
      expectedBindingRevision: binding.revision,
    };
    let changed = false;
    searchHook = async () => {
      if (changed) return;
      changed = true;
      const row = await db
        .selectFrom("music_representations")
        .selectAll()
        .where("id", "=", target.representationId)
        .executeTakeFirstOrThrow();
      await db
        .insertInto("music_rendition_desired_assignments")
        .values({
          representation_id: row.id,
          profile_id: row.profile_id,
          root_folder_id: row.root_folder_id,
          audio_target: row.audio_target,
          revision: 1,
          created_at: now,
          updated_at: now,
        })
        .execute();
    };
    const outcome = await core.acquireRendition({
      ...input(),
      expectedBindingRevision: binding.revision,
      assertActive: (connection = db) =>
        assertMusicRenditionAcquisitionAccess(connection, runtime, payload),
    });
    expect(changed).toBe(true);
    expect(outcome.status).toBe("blocked");
    expect(calls).toContain("POST /api/v0/searches");
    expect(calls.filter((call) => call.includes("/api/v0/transfers"))).toEqual([]);
    expect(await db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("soulseek_candidate_snapshots").selectAll().execute()).toEqual([]);
  });
  it("rechecks revoked authority after asynchronous binding validation before search dispatch", async () => {
    let armed = false,
      revoked = false;
    applicationHook = () => {
      armed = true;
    };
    const db = ctx.handle.db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (
          armed &&
          result.rows.some(
            (row) =>
              typeof row === "object" &&
              row !== null &&
              "artist_identity_id" in row &&
              "album_type" in row
          )
        )
          revoked = true;
        return result;
      },
    });
    const outcome = await service(true, db).acquireRendition({
      ...input(),
      assertActive: async () => {
        if (revoked) throw new Error("Revoked during binding validation");
      },
    });
    expect(revoked).toBe(true);
    expect(outcome.status).toBe("blocked");
    expect(calls.filter((call) => call.includes("/api/v0/searches"))).toEqual([]);
    expect(await db.selectFrom("soulseek_candidate_snapshots").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual([]);
  });
  it("checks the queued binding revision at the first capture before capability discovery", async () => {
    const binding = await captureMusicRenditionBinding(ctx.handle.db, target);
    await ctx.handle.db.updateTable("tracks").set({ title: "Changed after job review" }).execute();
    const outcome = await service().acquireRendition({
      ...input(),
      expectedBindingRevision: binding.revision,
    });
    expect(calls).toEqual([]);
    expect(outcome.status).toBe("blocked");
    expect(
      await ctx.handle.db.selectFrom("soulseek_candidate_snapshots").selectAll().execute()
    ).toEqual([]);
    expect(await ctx.handle.db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual([]);
  });
  it("refuses absent mutation or acquisition authority before transport and evidence writes", async () => {
    expect((await service(false).acquireRendition(input())).status).toBe("blocked");
    expect(
      (await service().acquireRendition({ ...input(), authorizeDownload: async () => null })).status
    ).toBe("blocked");
    expect(calls).toEqual([]);
    expect(await ctx.handle.db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual([]);
    expect(
      await ctx.handle.db.selectFrom("soulseek_candidate_snapshots").selectAll().execute()
    ).toEqual([]);
  });
  it("selects and persists an exact v3 slot/root/goal binding, never an album transfer", async () => {
    await service().acquireRendition(input());
    const row = await ctx.handle.db
      .selectFrom("soulseek_transfers")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(row.resource_ref).toBe(`music-rendition:${target.representationId}`);
    const envelope = JSON.parse(row.candidate);
    expect(envelope.version).toBe(3);
    expect(envelope.binding.representationId).toBe(target.representationId);
    expect(envelope.binding.root.path).toBe("/disposable/runtime-flac");
    expect(envelope.binding.audioGoal.codec).toBe("flac");
  });
  it("retains a terminal transfer for the same job rather than searching again after lost completion", async () => {
    const executionJobId = randomUUID();
    const binding = await captureMusicRenditionBinding(ctx.handle.db, target);
    const request = { ...input(), executionJobId, expectedBindingRevision: binding.revision };
    await service().acquireRendition(request);
    const row = await ctx.handle.db
      .selectFrom("soulseek_transfers")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(row.correlation_id).toBe(`music-rendition-job:${executionJobId}`);
    const envelope = JSON.parse(row.candidate);
    await ctx.handle.db
      .updateTable("soulseek_transfers")
      .set({ state: "imported", completed_path: envelope.destination })
      .where("id", "=", row.id)
      .execute();
    calls.length = 0;
    const retry = await service().acquireRendition(request);
    expect(calls).toEqual([]);
    expect(retry.status).toBe("blocked"); // No valid journal: refuse, never replace proof with counts.
    expect(await ctx.handle.db.selectFrom("soulseek_transfers").selectAll().execute()).toHaveLength(
      1
    );
  });
  it("passes the scoped SQL transaction to acquisition authorization without reading its own base pool", async () => {
    const connections: boolean[] = [];
    await service().acquireRendition({
      ...input(),
      authorizeDownload: async (connection = ctx.handle.db) => {
        connections.push(connection.isTransaction);
        await connection
          .selectFrom("music_representations")
          .select("id")
          .where("id", "=", target.representationId)
          .execute();
        return mintTestCapability("ACQUISITION", "fixture.transaction-download");
      },
    });
    expect(connections).toContain(true);
    expect(calls).toContain("POST /api/v0/transfers/downloads/batches");
    expect(await ctx.handle.db.selectFrom("soulseek_transfers").selectAll().execute()).toHaveLength(
      1
    );
  });
  it.each(["duplicate", "resource", "username", "revision"])(
    "refuses a %s execution association before any new transport",
    async (kind) => {
      const executionJobId = randomUUID();
      const binding = await captureMusicRenditionBinding(ctx.handle.db, target);
      const request = { ...input(), executionJobId, expectedBindingRevision: binding.revision };
      await service().acquireRendition(request);
      const row = await ctx.handle.db
        .selectFrom("soulseek_transfers")
        .selectAll()
        .executeTakeFirstOrThrow();
      if (kind === "duplicate")
        await ctx.handle.db
          .insertInto("soulseek_transfers")
          .values({ ...row, id: randomUUID() })
          .execute();
      if (kind === "resource")
        await ctx.handle.db
          .updateTable("soulseek_transfers")
          .set({ resource_ref: "album:wrong" })
          .execute();
      if (kind === "username")
        await ctx.handle.db.updateTable("soulseek_transfers").set({ username: "wrong" }).execute();
      calls.length = 0;
      const outcome = await service().acquireRendition({
        ...request,
        ...(kind === "revision" ? { expectedBindingRevision: "b".repeat(64) } : {}),
      });
      expect(calls).toEqual([]);
      expect(outcome.status).toBe("blocked");
    }
  );
  it("does not select another lossless codec for an exact FLAC slot", async () => {
    filename = "@@/Bound album/01 First track.wav";
    expect((await service().acquireRendition(input())).status).toBe("no-winner");
    expect(await ctx.handle.db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual([]);
    expect(calls.some((call) => call === "POST /api/v0/transfers/downloads/batches")).toBe(false);
  });
  it.each(["duplicate", "reassigned"])(
    "rechecks a %s job association after lookup before batch polling",
    async (kind) => {
      keepDownloading = true;
      const executionJobId = randomUUID();
      const binding = await captureMusicRenditionBinding(ctx.handle.db, target);
      const request = { ...input(), executionJobId, expectedBindingRevision: binding.revision };
      await service().acquireRendition(request);
      const row = await ctx.handle.db
        .selectFrom("soulseek_transfers")
        .selectAll()
        .executeTakeFirstOrThrow();
      let lookedUp = false,
        changed = false;
      const db = ctx.handle.db.withPlugin({
        transformQuery: ({ node }) => node,
        transformResult: async ({ result }) => {
          if (
            result.rows.some(
              (row) =>
                typeof row === "object" &&
                row !== null &&
                "candidate" in row &&
                "album_identity_id" in row &&
                !("state" in row)
            )
          )
            lookedUp = true;
          return result;
        },
      });
      calls.length = 0;
      await service(true, db).acquireRendition({
        ...request,
        assertActive: async (trx = db) => {
          if (lookedUp && !changed) {
            changed = true;
            if (kind === "duplicate")
              await trx
                .insertInto("soulseek_transfers")
                .values({ ...row, id: randomUUID() })
                .execute();
            else
              await trx
                .updateTable("soulseek_transfers")
                .set({ correlation_id: "another-execution" })
                .where("id", "=", row.id)
                .execute();
          }
        },
      });
      expect(changed).toBe(true);
      expect(calls).toEqual([]);
    }
  );
  it("holds scoped policy drift during provider search before snapshots or batch admission", async () => {
    searchHook = async () => {
      await new PolicyRepository(ctx.handle.db).setFields(
        { scopeType: "representation", scopeId: target.representationId },
        { requireComplete: false }
      );
    };
    expect((await service().acquireRendition(input())).status).toBe("blocked");
    expect(await ctx.handle.db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual([]);
    expect(
      await ctx.handle.db.selectFrom("soulseek_candidate_snapshots").selectAll().execute()
    ).toEqual([]);
  });
  it("rolls back candidate evidence if current authority is revoked inside its commit frame", async () => {
    const db = ctx.handle.db;
    const result = await service().acquireRendition({
      ...input(),
      assertActive: async (transaction) => {
        if (
          transaction?.isTransaction &&
          (await transaction
            .selectFrom("soulseek_candidate_snapshots")
            .select("id")
            .executeTakeFirst())
        )
          throw new Error("Revoked while persisting evidence");
      },
    });
    expect(result.status).toBe("blocked");
    expect(calls.some((call) => call === "POST /api/v0/searches")).toBe(true);
    expect(await db.selectFrom("soulseek_candidate_snapshots").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual([]);
  });
  it("does not suppress another slot when the first slot has an active transfer", async () => {
    const db = ctx.handle.db,
      row = await db
        .selectFrom("music_representations")
        .selectAll()
        .where("id", "=", target.representationId)
        .executeTakeFirstOrThrow();
    const rootId = await new RootFolderRepository(db).create({
      domain: "music",
      path: "/disposable/runtime-mp3",
      label: "MP3",
    });
    const profiles = new RepresentationProfileRepository(db),
      profile = await profiles.get(row.profile_id);
    const goal = { version: 1 as const, tier: "lossy" as const, codec: "mp3" };
    const second = { ...target, representationId: randomUUID() };
    await profiles.update(row.profile_id, {
      slots: [
        ...profile!.slots,
        {
          key: "mp3",
          label: "MP3",
          rootFolderId: rootId,
          qualityProfileId: null,
          clientTag: "music-mp3",
          required: true,
          audioTarget: goal,
        },
      ],
    });
    await db
      .insertInto("music_representations")
      .values({
        ...row,
        id: second.representationId,
        root_folder_id: rootId,
        slot_key: "mp3",
        audio_target: JSON.stringify(goal),
      })
      .execute();
    await new PolicyRepository(db).setFields(
      { scopeType: "representation", scopeId: second.representationId },
      { minFormatTier: "lossy" }
    );
    keepDownloading = true;
    await service().acquireRendition(input());
    expect(
      (
        await db
          .selectFrom("soulseek_transfers")
          .select("state")
          .where("resource_ref", "=", `music-rendition:${target.representationId}`)
          .executeTakeFirstOrThrow()
      ).state
    ).toBe("downloading");
    filename = "@@/Bound album/01 First track.mp3";
    await service().acquireRendition({ ...input(), target: second });
    const transfers = await db
      .selectFrom("soulseek_transfers")
      .select(["resource_ref", "candidate"])
      .execute();
    expect(transfers).toHaveLength(2);
    expect(new Set(transfers.map((row) => row.resource_ref)).size).toBe(2);
    const selected = await db
      .selectFrom("soulseek_candidate_snapshots")
      .select("match_evidence")
      .where("resource_ref", "=", `music-rendition:${second.representationId}`)
      .where("decision", "=", "selected")
      .executeTakeFirstOrThrow();
    const evidence = JSON.parse(selected.match_evidence);
    expect(evidence.rendition).toMatchObject({
      representationId: second.representationId,
      rootFolderId: rootId,
      audioGoal: goal,
    });
    expect(JSON.stringify(evidence)).not.toContain("/disposable/runtime-mp3");
  });
});
