import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { sql } from "@mediarr/database";
import { IdentityRepository, MetadataRepository, MusicRepository } from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import {
  up as upgradeDate,
  down as downgradeDate,
} from "../../../packages/database/src/migrations/0094_album_first_release_date.js";
import {
  getMusicMetadataProposal,
  getMusicMetadataRefresh,
} from "./services/musicMetadataRefresh.js";

const mbid = "11111111-1111-4111-8111-111111111111";
describe.each(await testDialects())("Music metadata refresh [$name]", ({ name, create }) => {
  let ctx: TestDbContext;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let runtime: ReturnType<typeof createRuntime>;
  let folder: string, albumId: string;
  let headers: { cookie: string };
  const url = () => `/api/v1/music/albums/${albumId}/metadata-refresh`;
  const review = () => app.inject({ url: url(), headers });
  const proposal = (jobId: string) => app.inject({ url: `${url()}/${jobId}`, headers });
  const apply = (jobId: string, expectedRevision: string) =>
    app.inject({
      method: "POST",
      url: `${url()}/${jobId}/apply`,
      headers,
      payload: { expectedRevision },
    });
  async function oldRevision() {
    const current = (await review()).json();
    const artist = await ctx.handle.db
      .selectFrom("album_groups")
      .select("artist_identity_id")
      .where("identity_id", "=", albumId)
      .executeTakeFirstOrThrow();
    const rows = await ctx.handle.db
      .selectFrom("external_aliases")
      .select(["id", "value", "verified_at", "confidence"])
      .where("identity_id", "=", albumId)
      .where("provider", "=", "musicbrainz")
      .where("namespace", "=", "album")
      .orderBy("id")
      .execute();
    const hash = (value: unknown) =>
      createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const metadata = hash({
      identityId: albumId,
      domain: "album",
      item: { title: current.metadata.title, year: current.metadata.year },
      fields: { title: current.metadata.fields.title, year: current.metadata.fields.year },
    });
    return hash({
      metadata,
      artistId: artist.artist_identity_id,
      aliases: rows.map((row) => ({
        id: row.id,
        value: row.value,
        verifiedAt: row.verified_at,
        confidence: row.confidence,
      })),
    });
  }
  async function completeProposal(
    fields: Record<string, unknown> = { title: "Provider title", year: 2002 },
    legacy = false
  ) {
    const fetch = vi.spyOn(runtime.musicBrainz, "fetch").mockResolvedValue({
      fields,
      aliases: [{ namespace: "music", value: mbid }],
      confidence: 0.97,
    });
    const initial = (await review()).json();
    let jobId: string;
    if (legacy) {
      const expectedRevision = await oldRevision();
      const actor = await ctx.handle.db
        .selectFrom("users")
        .select("id")
        .where("role", "=", "admin")
        .executeTakeFirstOrThrow();
      const migrationDb = ctx.handle.db as unknown as Parameters<typeof downgradeDate>[0];
      await downgradeDate(migrationDb);
      jobId = await runtime.engine.enqueue(
        "music.metadata-review",
        { version: 1, albumId, actorUserId: actor.id, expectedRevision, releaseGroupMbid: mbid },
        {
          resourceRef: `album:${albumId}`,
          correlationId: randomUUID(),
          workload: "enrichment",
          maxAttempts: 1,
          timeoutMs: 120_000,
        }
      );
      await upgradeDate(migrationDb);
    } else {
      const queued = await app.inject({
        method: "POST",
        url: url(),
        headers,
        payload: { expectedRevision: initial.revision },
      });
      expect(queued.statusCode).toBe(200);
      jobId = queued.json().jobId as string;
    }
    await runtime.engine.start();
    await vi.waitFor(
      async () => {
        expect((await runtime.engine.get(jobId))?.status).toBe("succeeded");
      },
      { timeout: 15_000, interval: 20 }
    );
    await runtime.engine.stop();
    return { jobId, fetch, view: (await proposal(jobId)).json() };
  }
  beforeEach(async () => {
    ctx = await create();
    folder = await mkdtemp(path.join(tmpdir(), "mediarr-metadata-refresh-"));
    runtime = createRuntime(ctx.handle.db, { dataDir: folder, pollMs: 20 });
    app = await buildApp({
      config: loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: folder,
        MEDIARR_LOG_LEVEL: "error",
      }),
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(folder, "no-web"),
    });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "refresh-fixture-password" },
    });
    headers = {
      cookie: `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`,
    };
    vi.spyOn(runtime, "authorizeDatabaseMutation").mockImplementation((_trx, op) =>
      mintTestCapability("DB_MUTATE", op)
    );
    const music = new MusicRepository(ctx.handle.db);
    const artist = await music.createArtist({ name: "Refresh fixture" });
    ({ albumId } = await music.addAlbum(artist, {
      title: "Original",
      releaseYear: 2001,
      tracks: [],
    }));
    await new IdentityRepository(ctx.handle.db).setExternalAlias(albumId, {
      provider: "musicbrainz",
      namespace: "album",
      value: mbid,
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    await runtime?.stop();
    await ctx?.cleanup();
    if (folder) {
      const relative = path.relative(path.resolve(tmpdir()), path.resolve(folder));
      if (
        relative.startsWith("..") ||
        path.isAbsolute(relative) ||
        !path.basename(folder).startsWith("mediarr-metadata-refresh-")
      )
        throw new Error("Unsafe fixture cleanup");
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("offers an identity-bound review without changing canonical metadata or queuing work", async () => {
    const aliases = await ctx.handle.db.selectFrom("external_aliases").selectAll().execute();
    const response = await app.inject({ url: url(), headers });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      albumId,
      provider: "musicbrainz",
      releaseGroupMbid: mbid,
      access: { canFetch: true },
      metadata: { title: "Original", year: 2001 },
    });
    expect(await ctx.handle.db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("external_aliases").selectAll().execute()).toEqual(
      aliases
    );
  });

  it("projects centrally suppressed execution without provider traffic or apply authority", async () => {
    const db = ctx.handle.db;
    const fetch = vi.spyOn(runtime.musicBrainz, "fetch").mockResolvedValue({
      fields: { title: "New review", year: 2002 },
      aliases: [{ namespace: "music", value: mbid }],
      confidence: 0.97,
    });
    const initial = (await review()).json();
    const aliases = await db.selectFrom("external_aliases").selectAll().execute();
    const queued = await app.inject({
      method: "POST",
      url: url(),
      headers,
      payload: { expectedRevision: initial.revision },
    });
    expect(queued.statusCode).toBe(200);
    const jobId = queued.json().jobId as string;
    await runtime.mode.setObserve(true);
    await runtime.engine.start();
    await vi.waitFor(
      async () => {
        expect((await runtime.engine.get(jobId))?.status).toBe("succeeded");
      },
      { timeout: 15_000, interval: 20 }
    );
    await runtime.engine.stop();
    expect(fetch).not.toHaveBeenCalled();
    const stored = await db
      .selectFrom("jobs")
      .selectAll()
      .where("id", "=", jobId)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(stored.result!)).toMatchObject({ suppressed: true });
    const response = await proposal(jobId);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: "suppressed",
      proposal: null,
      receivedAt: null,
      access: { canApply: false },
    });
    expect(response.body).not.toContain("effect ");
    await runtime.mode.setObserve(false);
    const restored = await proposal(jobId);
    expect(restored.statusCode).toBe(200);
    expect(restored.json()).toMatchObject({
      status: "suppressed",
      proposal: null,
      access: { canApply: false },
    });
    expect(restored.json().access.reason).toContain("suppressed");
    expect(restored.json().revision).toBe(response.json().revision);
    expect((await apply(jobId, restored.json().revision)).statusCode).toBe(409);
    expect((await review()).json().metadata).toEqual(initial.metadata);
    expect(await db.selectFrom("external_aliases").selectAll().execute()).toEqual(aliases);
    expect(await db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
    expect(
      await db
        .selectFrom("events")
        .selectAll()
        .where("type", "=", "music.album-metadata.refreshed")
        .execute()
    ).toEqual([]);

    for (const result of [
      null,
      "{}",
      JSON.stringify({ suppressed: false, skipped: "held" }),
      JSON.stringify({ suppressed: true, skipped: 1 }),
      JSON.stringify({ suppressed: true, skipped: "x".repeat(4097) }),
      JSON.stringify({ suppressed: true, skipped: "held", privatePath: "/private" }),
      "x".repeat(16385),
    ]) {
      await db.updateTable("jobs").set({ result }).where("id", "=", jobId).execute();
      expect((await proposal(jobId)).statusCode).toBe(409);
    }
    await db.updateTable("jobs").set({ result: stored.result }).where("id", "=", jobId).execute();
    if (name === "sqlite") {
      await sql`update jobs set result = cast(${stored.result} as blob) where id = ${jobId}`.execute(
        db
      );
      expect((await proposal(jobId)).statusCode).toBe(409);
      await db.updateTable("jobs").set({ result: stored.result }).where("id", "=", jobId).execute();
      await sql`update jobs set payload = cast(${stored.payload} as blob) where id = ${jobId}`.execute(
        db
      );
      expect((await proposal(jobId)).statusCode).toBe(409);
      await db
        .updateTable("jobs")
        .set({ payload: stored.payload })
        .where("id", "=", jobId)
        .execute();
    }
    await db
      .updateTable("jobs")
      .set({ result: JSON.stringify({ suppressed: true, skipped: "/private/changed" }) })
      .where("id", "=", jobId)
      .execute();
    const changed = await proposal(jobId);
    expect(changed.statusCode).toBe(200);
    expect(changed.json().revision).not.toBe(restored.json().revision);
    expect(changed.body).not.toContain("/private");
    await db.updateTable("jobs").set({ result: stored.result }).where("id", "=", jobId).execute();
    const inconsistent = await runtime.events.append("music.album-metadata.refreshed", {
      jobId,
      resourceRef: `album:${albumId}`,
      payload: {},
    });
    expect((await proposal(jobId)).statusCode).toBe(409);
    expect((await apply(jobId, restored.json().revision)).statusCode).toBe(409);
    await db.deleteFrom("events").where("id", "=", inconsistent.id).execute();
    const payload = JSON.parse(stored.payload);
    await db
      .updateTable("jobs")
      .set({ payload: JSON.stringify({ ...payload, actorUserId: randomUUID() }) })
      .where("id", "=", jobId)
      .execute();
    expect((await proposal(jobId)).statusCode).toBe(403);
    await db
      .updateTable("jobs")
      .set({ payload: stored.payload, resource_ref: `album:${randomUUID()}` })
      .where("id", "=", jobId)
      .execute();
    expect((await proposal(jobId)).statusCode).toBe(404);
    await db
      .updateTable("jobs")
      .set({ resource_ref: stored.resource_ref })
      .where("id", "=", jobId)
      .execute();
    const fresh = await completeProposal();
    expect(fresh.jobId).not.toBe(jobId);
    expect(fresh.view).toMatchObject({ status: "succeeded", access: { canApply: true } });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await proposal(jobId)).json().status).toBe("suppressed");
  });

  it.each(["2002", "2002-02", "2002-02-28"])(
    "reviews and adopts precise group date %s without edition changes",
    async (date) => {
      const db = ctx.handle.db;
      const editions = await db.selectFrom("album_editions").selectAll().execute();
      const aliases = await db.selectFrom("external_aliases").selectAll().execute();
      const { jobId, view } = await completeProposal({
        title: "Dated",
        year: 2002,
        firstReleaseDate: date,
      });
      expect(view).toMatchObject({
        metadata: { firstReleaseDate: null },
        proposal: { firstReleaseDate: date },
      });
      const stored = await db
        .selectFrom("jobs")
        .select(["payload", "result"])
        .where("id", "=", jobId)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(stored.payload).version).toBe(2);
      expect(JSON.parse(stored.result!).firstReleaseDate).toBe(date);
      const result = await apply(jobId, view.revision);
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({
        applied: ["title", "year", "firstReleaseDate"],
        candidates: [],
        metadata: {
          year: 2002,
          firstReleaseDate: date,
          fields: {
            firstReleaseDate: {
              locked: false,
              value: date,
              sourceId: mbid,
              fetchedAt: view.receivedAt,
            },
          },
        },
      });
      expect(await db.selectFrom("album_editions").selectAll().execute()).toEqual(editions);
      expect(await db.selectFrom("external_aliases").selectAll().execute()).toEqual(aliases);
    }
  );

  it("keeps date/year candidates when a manually locked year disagrees, including unlocked date", async () => {
    await new MetadataRepository(ctx.handle.db).setField(albumId, "year", 2001, {
      provider: "manual",
    });
    const { jobId, view } = await completeProposal({
      title: "Dated",
      year: 2002,
      firstReleaseDate: "2002-02",
    });
    const result = await apply(jobId, view.revision);
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({
      applied: ["title"],
      candidates: ["year", "firstReleaseDate"],
      metadata: { year: 2001, firstReleaseDate: null, fields: { firstReleaseDate: null } },
    });
    expect(
      await new MetadataRepository(ctx.handle.db).getCandidates(albumId, "firstReleaseDate")
    ).toContainEqual(expect.objectContaining({ value: "2002-02" }));
  });

  it("retains a known group date when a new provider response omits precise evidence", async () => {
    await new MetadataRepository(ctx.handle.db).setField(albumId, "firstReleaseDate", "2001-04", {
      provider: "manual",
    });
    const { jobId, view } = await completeProposal({
      title: "Retained",
      year: 2001,
      firstReleaseDate: null,
    });
    expect(view.proposal).not.toHaveProperty("firstReleaseDate");
    const result = await apply(jobId, view.revision);
    expect(result.statusCode).toBe(200);
    expect(result.json().metadata.firstReleaseDate).toBe("2001-04");
  });

  it("refuses date injection into a legacy version1 stored proof", async () => {
    const db = ctx.handle.db;
    const { jobId } = await completeProposal();
    const job = await db
      .selectFrom("jobs")
      .select(["payload", "result"])
      .where("id", "=", jobId)
      .executeTakeFirstOrThrow();
    await db
      .updateTable("jobs")
      .set({
        payload: JSON.stringify({
          ...JSON.parse(job.payload),
          version: 1,
          expectedRevision: await oldRevision(),
        }),
        result: JSON.stringify({
          ...JSON.parse(job.result!),
          version: 1,
          firstReleaseDate: "2002-01",
        }),
      })
      .where("id", "=", jobId)
      .execute();
    expect((await proposal(jobId)).statusCode).toBe(409);
    expect((await review()).json().metadata.firstReleaseDate).toBeNull();
  });

  it("executes and applies a legacy version1 job without extending its reviewed fields", async () => {
    const { jobId, view } = await completeProposal(
      { title: "Legacy", year: 2002, firstReleaseDate: "2002-02" },
      true
    );
    expect(view.proposal).not.toHaveProperty("firstReleaseDate");
    const job = await runtime.engine.get(jobId);
    expect(JSON.parse(job!.result!)).toMatchObject({ version: 1, year: 2002 });
    expect(JSON.parse(job!.result!)).not.toHaveProperty("firstReleaseDate");
    const result = await apply(jobId, view.revision);
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({
      applied: ["title", "year"],
      metadata: { firstReleaseDate: null },
    });
  });
  it.each(["2001-03", null])(
    "invalidates an actual legacy proof after a reviewed date mutation %s",
    async (date) => {
      const { jobId, view } = await completeProposal({ title: "Legacy", year: 2002 }, true);
      await new MetadataRepository(ctx.handle.db).setField(albumId, "firstReleaseDate", date, {
        provider: "manual",
      });
      expect((await proposal(jobId)).json().access.canApply).toBe(false);
      expect((await apply(jobId, view.revision)).statusCode).toBe(409);
      expect((await review()).json().metadata).toMatchObject({
        title: "Original",
        year: 2001,
        firstReleaseDate: date,
      });
      expect(
        await ctx.handle.db
          .selectFrom("events")
          .select("id")
          .where("type", "=", "music.album-metadata.refreshed")
          .execute()
      ).toEqual([]);
    }
  );

  it.each([
    { year: 2002, firstReleaseDate: "2002-02-29" },
    { year: 2002, firstReleaseDate: "2003-01" },
    { year: 2002, firstReleaseDate: "2002\n" },
  ])(
    "refuses invalid or contradictory provider date evidence %j before producing a usable proof",
    async (fields) => {
      vi.spyOn(runtime.musicBrainz, "fetch").mockResolvedValue({
        fields: { title: "Must not apply", ...fields },
        aliases: [{ namespace: "music", value: mbid }],
        confidence: 0.97,
      });
      const before = (await review()).json();
      const queued = await app.inject({
        method: "POST",
        url: url(),
        headers,
        payload: { expectedRevision: before.revision },
      });
      const jobId = queued.json().jobId as string;
      await runtime.engine.start();
      await vi.waitFor(
        async () => expect((await runtime.engine.get(jobId))?.status).toBe("failed"),
        { timeout: 15_000, interval: 20 }
      );
      await runtime.engine.stop();
      expect((await proposal(jobId)).json()).toMatchObject({
        status: "failed",
        proposal: null,
        access: { canApply: false },
      });
      expect((await review()).json()).toEqual(before);
      expect(await ctx.handle.db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
    }
  );

  it("queues one exact reviewed request and rejects stale/client-supplied provider values", async () => {
    const review = (await app.inject({ url: url(), headers })).json();
    const queue = () =>
      app.inject({
        method: "POST",
        url: url(),
        headers,
        payload: { expectedRevision: review.revision },
      });
    const first = await queue(),
      second = await queue();
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json().jobId).toBe(first.json().jobId);
    const jobs = await ctx.handle.db.selectFrom("jobs").selectAll().execute();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      type: "music.metadata-review",
      resource_ref: `album:${albumId}`,
    });
    const injected = await app.inject({
      method: "POST",
      url: url(),
      headers,
      payload: { expectedRevision: review.revision, title: "Injected" },
    });
    expect(injected.statusCode).toBe(400);
    await new MetadataRepository(ctx.handle.db).setField(albumId, "title", "Changed", {
      provider: "manual",
    });
    expect((await queue()).statusCode).toBe(409);
  });

  it("keeps missing or malformed canonical aliases readable but not fetchable", async () => {
    await ctx.handle.db.deleteFrom("external_aliases").where("identity_id", "=", albumId).execute();
    const missing = await app.inject({ url: url(), headers });
    expect(missing.statusCode).toBe(200);
    expect(missing.json()).toMatchObject({ releaseGroupMbid: null, access: { canFetch: false } });
    expect(
      (
        await app.inject({
          method: "POST",
          url: url(),
          headers,
          payload: { expectedRevision: missing.json().revision },
        })
      ).statusCode
    ).toBe(409);
    await new IdentityRepository(ctx.handle.db).setExternalAlias(albumId, {
      provider: "musicbrainz",
      namespace: "album",
      value: "not-an-id",
    });
    expect((await app.inject({ url: url(), headers })).json()).toMatchObject({
      releaseGroupMbid: null,
      access: { canFetch: false },
    });
    expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
  });

  it("fetches a durable proposal, then atomically applies only reviewed title/year", async () => {
    const db = ctx.handle.db;
    const aliases = await db.selectFrom("external_aliases").selectAll().execute();
    const editions = await db.selectFrom("album_editions").selectAll().execute();
    const { jobId, fetch, view } = await completeProposal();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![0]).toEqual({ domain: "music", aliasValue: mbid });
    expect(view).toMatchObject({
      status: "succeeded",
      access: { canApply: true },
      proposal: { title: "Provider title", year: 2002 },
    });
    expect(await db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
    expect(
      await db.selectFrom("album_groups").select(["title", "release_year"]).executeTakeFirst()
    ).toEqual({ title: "Original", release_year: 2001 });
    const result = await apply(jobId, view.revision);
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({
      albumId,
      jobId,
      status: "applied",
      applied: ["title", "year"],
      candidates: [],
      metadata: {
        title: "Provider title",
        year: 2002,
        fields: { title: { locked: false, sourceProvider: "musicbrainz", sourceId: mbid } },
      },
    });
    expect(await db.selectFrom("external_aliases").selectAll().execute()).toEqual(aliases);
    expect(await db.selectFrom("album_editions").selectAll().execute()).toEqual(editions);
    expect((await apply(jobId, view.revision)).statusCode).toBe(409);
    expect((await proposal(jobId)).json()).toMatchObject({
      status: "applied",
      access: { canApply: false },
    });
    expect(
      await db
        .selectFrom("events")
        .select("id")
        .where("type", "=", "music.album-metadata.refreshed")
        .execute()
    ).toHaveLength(1);
  });

  it("preserves manual locks as candidates and never clears a year omitted by the provider", async () => {
    const db = ctx.handle.db;
    await new MetadataRepository(db).setField(albumId, "title", "Manual title", {
      provider: "manual",
    });
    const { jobId, view } = await completeProposal({ title: "Candidate title" });
    const result = await apply(jobId, view.revision);
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({
      applied: [],
      candidates: ["title"],
      metadata: { title: "Manual title", year: 2001 },
    });
    expect(
      await db.selectFrom("metadata_field_candidates").select(["field", "value"]).execute()
    ).toEqual([{ field: "title", value: JSON.stringify("Candidate title") }]);
    expect((await apply(jobId, view.revision)).statusCode).toBe(409);
  });

  it.each(["metadata", "date", "alias", "parent", "cancel", "expiry"])(
    "refuses a proposal after %s drift",
    async (kind) => {
      const db = ctx.handle.db;
      const { jobId, view } = await completeProposal();
      if (kind === "metadata")
        await new MetadataRepository(db).setField(albumId, "title", "New manual title", {
          provider: "manual",
        });
      if (kind === "alias")
        await new IdentityRepository(db).setExternalAlias(albumId, {
          provider: "musicbrainz",
          namespace: "album",
          value: "22222222-2222-4222-8222-222222222222",
        });
      if (kind === "parent") {
        const other = await new MusicRepository(db).createArtist({ name: "Other" });
        await db
          .updateTable("album_groups")
          .set({ artist_identity_id: other })
          .where("identity_id", "=", albumId)
          .execute();
      }
      if (kind === "cancel")
        await db.updateTable("jobs").set({ cancel_requested: 1 }).where("id", "=", jobId).execute();
      if (kind === "date")
        await new MetadataRepository(db).setField(albumId, "firstReleaseDate", "2001-03", {
          provider: "manual",
        });
      if (kind === "expiry") {
        const job = await runtime.engine.get(jobId);
        await db
          .updateTable("jobs")
          .set({
            result: JSON.stringify({
              ...JSON.parse(job!.result!),
              receivedAt: "2001-01-01T00:00:00.000Z",
            }),
          })
          .where("id", "=", jobId)
          .execute();
      }
      expect((await proposal(jobId)).json().access.canApply).toBe(false);
      expect((await apply(jobId, view.revision)).statusCode).toBe(409);
      expect(
        await db
          .selectFrom("events")
          .select("id")
          .where("type", "=", "music.album-metadata.refreshed")
          .execute()
      ).toEqual([]);
    }
  );

  it("admits exactly one concurrent Apply and preserves a durable single audit", async () => {
    const { jobId, view } = await completeProposal();
    const results = await Promise.all([apply(jobId, view.revision), apply(jobId, view.revision)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect(
      await ctx.handle.db
        .selectFrom("events")
        .select("id")
        .where("type", "=", "music.album-metadata.refreshed")
        .execute()
    ).toHaveLength(1);
  });

  it.each([false, true])(
    "retains provider receipt time when applying later, locked=%s",
    async (locked) => {
      const db = ctx.handle.db;
      if (locked) {
        await new MetadataRepository(db).setField(albumId, "title", "Manual", {
          provider: "manual",
        });
        await new MetadataRepository(db).setField(albumId, "year", 2003, { provider: "manual" });
      }
      const { jobId } = await completeProposal();
      const job = await runtime.engine.get(jobId);
      const receivedAt = new Date(Date.now() - 60_000).toISOString();
      await db
        .updateTable("jobs")
        .set({ result: JSON.stringify({ ...JSON.parse(job!.result!), receivedAt }) })
        .where("id", "=", jobId)
        .execute();
      const current = (await proposal(jobId)).json();
      const result = await apply(jobId, current.revision);
      expect(result.statusCode).toBe(200);
      if (locked) {
        const candidates = await db
          .selectFrom("metadata_field_candidates")
          .select(["field", "fetched_at"])
          .orderBy("field")
          .execute();
        expect(candidates).toEqual([
          { field: "title", fetched_at: receivedAt },
          { field: "year", fetched_at: receivedAt },
        ]);
      } else {
        expect(result.json().metadata.fields.title.fetchedAt).toBe(receivedAt);
        expect(result.json().metadata.fields.year.fetchedAt).toBe(receivedAt);
      }
    }
  );

  it("rolls back both fields when audit insertion fails", async () => {
    const db = ctx.handle.db;
    const { jobId, view } = await completeProposal({
      title: "Provider title",
      year: 2002,
      firstReleaseDate: "2002-04",
    });
    const before = (await review()).json();
    if (name === "sqlite")
      await sql`create trigger fail_music_refresh before insert on events when new.type = 'music.album-metadata.refreshed' begin select raise(abort, 'fixture failure'); end`.execute(
        db
      );
    else {
      await sql`create function fail_music_refresh() returns trigger language plpgsql as $$ begin raise exception 'fixture failure'; end $$`.execute(
        db
      );
      await sql`create trigger fail_music_refresh before insert on events for each row when (new.type = 'music.album-metadata.refreshed') execute function fail_music_refresh()`.execute(
        db
      );
    }
    expect((await apply(jobId, view.revision)).statusCode).toBe(500);
    expect((await review()).json()).toEqual(before);
    expect(await db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
    expect((await proposal(jobId)).json().access.canApply).toBe(true);
  });

  it.each(["role", "mode"])(
    "rolls back when %s changes during the final audit admission",
    async (kind) => {
      const db = ctx.handle.db;
      const { jobId, view } = await completeProposal({
        title: "Provider title",
        year: 2002,
        firstReleaseDate: "2002-04",
      });
      const before = (await review()).json();
      let revoked = false;
      vi.mocked(runtime.authorizeDatabaseMutation).mockImplementation(async (trx, op) => {
        if (
          trx.isTransaction &&
          (await trx
            .selectFrom("events")
            .select("id")
            .where("type", "=", "music.album-metadata.refreshed")
            .executeTakeFirst())
        ) {
          revoked = true;
          if (kind === "mode") return null;
          await trx.updateTable("users").set({ role: "user" }).execute();
        }
        return mintTestCapability("DB_MUTATE", op);
      });
      expect((await apply(jobId, view.revision)).statusCode).toBe(kind === "mode" ? 503 : 403);
      expect(revoked).toBe(true);
      expect((await review()).json()).toEqual(before);
      expect(await db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
      expect(
        await db
          .selectFrom("events")
          .select("id")
          .where("type", "=", "music.album-metadata.refreshed")
          .execute()
      ).toEqual([]);
    }
  );

  it("keeps failed external calls out of canonical metadata and preserves truthful proposal status", async () => {
    vi.spyOn(runtime.musicBrainz, "fetch").mockRejectedValue(new Error("fixture provider outage"));
    const before = (await review()).json();
    const queued = await app.inject({
      method: "POST",
      url: url(),
      headers,
      payload: { expectedRevision: before.revision },
    });
    const jobId = queued.json().jobId as string;
    await runtime.engine.start();
    await vi.waitFor(async () => expect((await runtime.engine.get(jobId))?.status).toBe("failed"), {
      timeout: 15_000,
      interval: 20,
    });
    await runtime.engine.stop();
    expect((await proposal(jobId)).json()).toMatchObject({
      status: "failed",
      proposal: null,
      access: { canApply: false },
    });
    expect((await review()).json()).toEqual(before);
    expect(await ctx.handle.db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
  });

  it("rejects stale metadata after the provider call without saving fields or a usable proposal", async () => {
    const db = ctx.handle.db;
    vi.spyOn(runtime.musicBrainz, "fetch").mockImplementation(async () => {
      await new MetadataRepository(db).setField(albumId, "title", "Concurrent manual", {
        provider: "manual",
      });
      return {
        fields: { title: "Provider title" },
        aliases: [{ namespace: "music", value: mbid }],
      };
    });
    const before = (await review()).json();
    const queued = await app.inject({
      method: "POST",
      url: url(),
      headers,
      payload: { expectedRevision: before.revision },
    });
    const jobId = queued.json().jobId as string;
    await runtime.engine.start();
    await vi.waitFor(async () => expect((await runtime.engine.get(jobId))?.status).toBe("failed"), {
      timeout: 15_000,
      interval: 20,
    });
    await runtime.engine.stop();
    expect((await review()).json().metadata.title).toBe("Concurrent manual");
    expect((await proposal(jobId)).json()).toMatchObject({
      status: "failed",
      proposal: null,
      access: { canApply: false },
    });
  });

  it("denies unauthorized writes while preserving readable current evidence", async () => {
    const { jobId, view } = await completeProposal();
    expect((await app.inject({ url: url() })).statusCode).toBe(401);
    await ctx.handle.db.updateTable("users").set({ role: "user" }).execute();
    expect((await review()).json().access.canFetch).toBe(false);
    expect((await proposal(jobId)).json().access.canApply).toBe(false);
    expect((await apply(jobId, view.revision)).statusCode).toBe(403);
    await ctx.handle.db.updateTable("users").set({ role: "admin" }).execute();
    vi.mocked(runtime.authorizeDatabaseMutation).mockRestore();
    await runtime.mode.setObserve(true);
    expect((await review()).json().access.canFetch).toBe(false);
    expect((await proposal(jobId)).json().access.canApply).toBe(false);
    expect((await apply(jobId, view.revision)).statusCode).toBe(503);
    expect(
      (
        await app.inject({
          method: "POST",
          url: url(),
          headers,
          payload: { expectedRevision: (await review()).json().revision },
        })
      ).statusCode
    ).toBe(503);
  });

  it("refuses an existing proposal and new fetches while an import remains unresolved", async () => {
    const db = ctx.handle.db;
    const { jobId, view } = await completeProposal();
    const edition = await db
      .selectFrom("album_editions")
      .select("id")
      .where("album_group_identity_id", "=", albumId)
      .executeTakeFirstOrThrow();
    const id = randomUUID(),
      now = new Date().toISOString();
    await db
      .insertInto("import_plans")
      .values({
        id,
        status: "completed",
        plan: "{}",
        correlation_id: id,
        created_at: now,
        updated_at: now,
        completed_at: now,
        error: null,
        op_count: 0,
      })
      .execute();
    await db
      .insertInto("music_import_fulfillments")
      .values({
        plan_id: id,
        transfer_id: randomUUID(),
        edition_id: edition.id,
        track_id: randomUUID(),
        payload: "{}",
        status: "pending",
        file_asset_id: null,
        created_at: now,
        completed_at: null,
      })
      .execute();
    expect((await proposal(jobId)).json().access.canApply).toBe(false);
    expect((await apply(jobId, view.revision)).statusCode).toBe(409);
    const current = (await review()).json();
    expect(current.access.canFetch).toBe(false);
    expect(
      (
        await app.inject({
          method: "POST",
          url: url(),
          headers,
          payload: { expectedRevision: current.revision },
        })
      ).statusCode
    ).toBe(409);
    expect(await db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
  });

  it.each(["payload", "result", "alias", "status", "generation", "confidence"])(
    "rejects oversized %s without hydrating it across the driver",
    async (kind) => {
      const db = ctx.handle.db;
      const { jobId } = await completeProposal();
      const actorUserId = (await db.selectFrom("users").select("id").executeTakeFirstOrThrow()).id;
      // Indexed text still exceeds every service budget, but must remain
      // physically storable in PostgreSQL so the read guard is exercised.
      const huge = "x".repeat(kind === "alias" || kind === "status" ? 100_000 : 500_000);
      if (name !== "sqlite" && kind === "confidence") {
        await expect(
          sql`update external_aliases set confidence = ${huge} where identity_id = ${albumId}`.execute(
            db
          )
        ).rejects.toThrow();
        return;
      }
      if (name !== "sqlite" && kind === "generation") {
        await expect(
          sql`update jobs set execution_generation = ${huge} where id = ${jobId}`.execute(db)
        ).rejects.toThrow();
        return;
      }
      if (kind === "alias")
        await db
          .updateTable("external_aliases")
          .set({ value: huge })
          .where("identity_id", "=", albumId)
          .execute();
      else if (kind === "confidence")
        await sql`update external_aliases set confidence = ${huge} where identity_id = ${albumId}`.execute(
          db
        );
      else if (kind === "generation")
        await sql`update jobs set execution_generation = ${huge} where id = ${jobId}`.execute(db);
      else
        await db
          .updateTable("jobs")
          .set({ [kind]: huge })
          .where("id", "=", jobId)
          .execute();
      const rows: unknown[] = [];
      const probed = db.withPlugin({
        transformQuery: ({ node }) => node,
        transformResult: async ({ result }) => {
          rows.push(...result.rows);
          return result;
        },
      });
      if (kind === "alias" || kind === "confidence")
        expect(
          (await getMusicMetadataRefresh(probed, runtime, { albumId, actorUserId })).access.canFetch
        ).toBe(false);
      else {
        let rejected = false;
        try {
          await getMusicMetadataProposal(probed, runtime, { albumId, actorUserId, jobId });
        } catch (error) {
          rejected = Boolean(
            error && typeof error === "object" && "statusCode" in error && error.statusCode === 409
          );
        }
        expect(rejected).toBe(true);
      }
      expect(JSON.stringify(rows).includes(huge)).toBe(false);
    }
  );
});
