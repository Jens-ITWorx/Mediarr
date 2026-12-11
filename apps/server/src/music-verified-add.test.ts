import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, sql, type Db } from "@mediarr/database";
import { IdentityRepository, MetadataRepository, MusicRepository } from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import { EventLog, JobEngine, type JobContext } from "@mediarr/jobs";
import { verifiedMusicAddSchema } from "@mediarr/contracts";
import { adoptMusicBrainz, type MusicBrainzAdoptionInput } from "./services/musicAdoption.js";
import {
  registerVerifiedMusicAdd,
  readVerifiedMusicAdd,
  listVerifiedMusicAdds,
  cancelVerifiedMusicAdd,
  resumeVerifiedMusicAdd,
  executeVerifiedMusicAdd,
  readCommittedVerifiedMusicAdd,
  verifiedMusicAddInputSchema,
} from "./services/musicVerifiedAdd.js";
import { down as downgrade } from "../../../packages/database/src/migrations/0096_music_add_requests.js";

type AddRuntime = Parameters<typeof registerVerifiedMusicAdd>[1];
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function selection(count = 1): MusicBrainzAdoptionInput {
  return {
    mbid: randomUUID(),
    name: "Fixture artist",
    monitored: false,
    releaseGroups: Array.from({ length: count }, (_, index) => ({
      mbid: randomUUID(),
      title: `Reviewed album ${index}`,
      albumType: "album" as const,
      monitored: false,
      year: 1999,
      firstReleaseDate: "1999-01",
      primaryType: "Album",
      secondaryTypes: ["Soundtrack"],
    })),
  };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe.each(await testDialects())("durable fresh Music Add [$name]", ({ name, create }) => {
  let fixture: TestDbContext, db: Db, actor: string, runtime: AddRuntime;
  let engines: JobEngine[], contexts: JobContext[], allowed: boolean;
  beforeEach(async () => {
    fixture = await create();
    db = fixture.handle.db;
    actor = randomUUID();
    await db
      .insertInto("users")
      .values({
        id: actor,
        username: `fixture-${actor}`,
        password_hash: "fixture",
        role: "admin",
        disabled_at: null,
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    allowed = true;
    runtime = {
      authorizeDatabaseMutation: vi.fn(async (_trx, op) =>
        allowed ? mintTestCapability("DB_MUTATE", op) : null
      ),
      metadata: {
        fetchProvider: vi.fn(async (_provider, lookup) => ({
          fields: { year: 2024, firstReleaseDate: "2024-02-29" },
          aliases: [{ namespace: "music", value: lookup.aliasValue! }],
          confidence: 0.97,
        })),
      },
      events: { publishCommitted: vi.fn(async () => undefined) },
    };
    engines = [];
    contexts = [];
  });
  afterEach(async () => {
    for (const engine of engines) await engine.stop();
    vi.restoreAllMocks();
    await fixture.cleanup();
  });
  function engine(after?: (job: JobContext) => Promise<void>) {
    const instance = new JobEngine(db, { pollMs: 5, leaseMs: 60_000, maxConcurrent: 1 });
    instance.registerHandler("music.add-verify", async (job) => {
      contexts.push(job);
      const result = await executeVerifiedMusicAdd(db, runtime, job);
      await after?.(job);
      return result;
    });
    engines.push(instance);
    return instance;
  }
  const register = (input: MusicBrainzAdoptionInput) =>
    registerVerifiedMusicAdd(db, runtime, input, actor, randomUUID());
  const read = (id: string) => readVerifiedMusicAdd(db, actor, id);
  async function noCanonical() {
    for (const table of [
      "artists",
      "album_groups",
      "album_editions",
      "external_aliases",
      "metadata_fields",
    ] as const)
      expect(await db.selectFrom(table).selectAll().execute()).toEqual([]);
    expect(
      await db.selectFrom("jobs").selectAll().where("type", "=", "music.resolve-tracks").execute()
    ).toEqual([]);
  }
  async function complete(id: string, worker = engine(), timeout = 30_000) {
    await worker.start();
    await vi.waitFor(
      async () => {
        const row = await db
          .selectFrom("music_add_requests")
          .select("status")
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
        expect(row.status).toBe("applied");
      },
      { timeout, interval: 15 }
    );
    await worker.stop();
    return read(id);
  }
  async function fastRetry(jobId: string) {
    await db
      .updateTable("jobs")
      .set({ backoff_base_ms: 1, run_at: nowIso() })
      .where("id", "=", jobId)
      .execute();
  }
  async function failed(jobId: string, worker = engine()) {
    await fastRetry(jobId);
    await worker.start();
    await vi.waitFor(async () => expect((await worker.get(jobId))?.status).toBe("failed"), {
      timeout: 10_000,
      interval: 15,
    });
    await worker.stop();
  }
  async function expireOthers(alias: string) {
    // Fixture a long wait using authentic stored witness shapes and hashes.
    const rows = await db.selectFrom("music_add_witnesses").selectAll().execute();
    for (const row of rows) {
      const evidence = JSON.parse(row.evidence_json);
      if (evidence.mbid === alias) continue;
      evidence.receivedAt = new Date(Date.now() - 16 * 60_000).toISOString();
      await db
        .updateTable("music_add_witnesses")
        .set({ evidence_json: JSON.stringify(evidence), evidence_hash: hash(evidence) })
        .where("request_id", "=", row.request_id)
        .where("revision", "=", row.revision)
        .where("group_index", "=", row.group_index)
        .execute();
    }
  }

  it("admits 500 groups without provider I/O or canonical identity and persists bounded job intent", async () => {
    const queued = await register(selection(500));
    expect(queued).toMatchObject({
      version: 1,
      status: "queued",
      verified: 0,
      total: 500,
      result: null,
    });
    expect(runtime.metadata.fetchProvider).not.toHaveBeenCalled();
    await noCanonical();
    expect(await db.selectFrom("jobs").selectAll().execute()).toHaveLength(1);
    const job = await db.selectFrom("jobs").selectAll().executeTakeFirstOrThrow();
    expect(job).toMatchObject({
      type: "music.add-verify",
      max_attempts: 3,
      timeout_ms: 120000,
      workload: "enrichment",
      resource_ref: `music-add:${queued.requestId}`,
    });
    expect(JSON.parse(job.payload)).toMatchObject({
      version: 1,
      requestId: queued.requestId,
      actorUserId: actor,
      revision: 1,
      cursor: 0,
    });
  });

  it.each(["2024", "2024-02", "2024-02-29"])(
    "uses fresh provider date precision %s and server receipt provenance",
    async (date) => {
      vi.mocked(runtime.metadata.fetchProvider).mockImplementation(async (_provider, lookup) => ({
        fields: { firstReleaseDate: date },
        aliases: [{ namespace: "music", value: lookup.aliasValue! }],
        confidence: 0.91,
        receivedAt: "2001-01-01T00:00:00.000Z",
      }));
      const input = selection();
      const queued = await register(input);
      const before = Date.now();
      const result = await complete(queued.requestId);
      expect(verifiedMusicAddSchema.safeParse(result).success).toBe(true);
      const albumId = result.result!.albums[0]!.albumId;
      expect(
        await db.selectFrom("album_groups").selectAll().executeTakeFirstOrThrow()
      ).toMatchObject({
        title: input.releaseGroups[0]!.title,
        release_year: 2024,
        first_release_date: date,
        monitored: 0,
      });
      const provenance = await new MetadataRepository(db).getAlbumField(
        albumId,
        "firstReleaseDate"
      );
      expect(provenance).toMatchObject({
        value: date,
        sourceProvider: "musicbrainz",
        confidence: 0.91,
      });
      expect(Date.parse(provenance!.fetchedAt)).toBeGreaterThanOrEqual(before);
      const witness = JSON.parse(
        (await db.selectFrom("music_add_witnesses").selectAll().executeTakeFirstOrThrow())
          .evidence_json
      );
      expect(provenance!.fetchedAt).toBe(witness.receivedAt);
      expect(runtime.metadata.fetchProvider).toHaveBeenCalledWith(
        "musicbrainz",
        { domain: "music", aliasValue: input.releaseGroups[0]!.mbid },
        { fresh: true, priority: "foreground", signal: expect.any(AbortSignal) }
      );
      expect(result.result!.trackJobs).toBe(1);
      expect(
        await db
          .selectFrom("events")
          .selectAll()
          .where("type", "=", "music.artist.verified-added")
          .execute()
      ).toHaveLength(1);
      expect(runtime.events!.publishCommitted).toHaveBeenCalledTimes(1);
    }
  );

  it.each([{}, { year: 2021 }, { year: null, firstReleaseDate: null }])(
    "missing provider date stays unknown and never borrows preview fields %j",
    async (fields) => {
      vi.mocked(runtime.metadata.fetchProvider).mockImplementation(async (_provider, lookup) => ({
        fields,
        aliases: [{ namespace: "music", value: lookup.aliasValue! }],
        confidence: 1,
      }));
      const queued = await register(selection());
      await complete(queued.requestId);
      expect(
        await db
          .selectFrom("album_groups")
          .select(["release_year", "first_release_date"])
          .executeTakeFirstOrThrow()
      ).toEqual({ release_year: "year" in fields ? fields.year : null, first_release_date: null });
    }
  );

  it.each([
    { fields: { year: 2024, firstReleaseDate: "2023-02" } },
    { fields: { firstReleaseDate: "2024-02-30" } },
    { fields: { year: null, firstReleaseDate: "2024" } },
    { fields: { year: 0 } },
    { fields: { year: "2024" } },
    { confidence: 1.1 },
    { confidence: -0.1 },
    { noMatch: true },
    { aliases: [{ namespace: "album", value: randomUUID() }] },
    { aliases: [{ namespace: "music", value: randomUUID() }] },
    {
      aliases: [
        { namespace: "music", value: randomUUID() },
        { namespace: "music", value: randomUUID() },
      ],
    },
  ])("refuses malformed or mismatched fresh authority atomically %j", async (override) => {
    vi.mocked(runtime.metadata.fetchProvider).mockImplementation(async (_provider, lookup) => ({
      fields: {},
      aliases: [{ namespace: "music", value: lookup.aliasValue! }],
      confidence: 0.9,
      ...override,
    }));
    const queued = await register(selection());
    await failed(queued.currentJobId!);
    await noCanonical();
    expect(await read(queued.requestId)).toMatchObject({
      status: "failed",
      error: expect.any(String),
      result: null,
    });
    expect(await db.selectFrom("music_add_witnesses").selectAll().execute()).toEqual([]);
  });

  it("outage retries through the actual engine, exposes generic failure and resumes immutable input", async () => {
    vi.mocked(runtime.metadata.fetchProvider).mockRejectedValue(
      new Error("C:/secret/provider?token=secret-fixture")
    );
    const queued = await register(selection());
    await failed(queued.currentJobId!);
    expect(runtime.metadata.fetchProvider).toHaveBeenCalledTimes(3);
    const before = await db.selectFrom("music_add_requests").selectAll().executeTakeFirstOrThrow();
    const status = await read(queued.requestId);
    expect(status.status).toBe("failed");
    expect(JSON.stringify(status)).not.toMatch(/secret|token|C:\//);
    expect(await db.selectFrom("music_add_requests").selectAll().executeTakeFirstOrThrow()).toEqual(
      before
    );
    vi.mocked(runtime.metadata.fetchProvider).mockImplementation(async (_provider, lookup) => ({
      fields: { firstReleaseDate: "2022-12" },
      aliases: [{ namespace: "music", value: lookup.aliasValue! }],
    }));
    const resumed = await resumeVerifiedMusicAdd(
      db,
      runtime,
      actor,
      queued.requestId,
      randomUUID()
    );
    expect(resumed.currentJobId).not.toBe(queued.currentJobId);
    await complete(queued.requestId);
    const after = await db.selectFrom("music_add_requests").selectAll().executeTakeFirstOrThrow();
    expect(after.input_json).toBe(before.input_json);
    expect(after.input_hash).toBe(before.input_hash);
    expect(after.revision).toBe(2);
  });

  it.each([
    "duplicate",
    "case duplicate",
    "conflicting duplicate",
    "over 500",
    "extra root",
    "extra group",
    "invalid calendar",
  ])("rejects invalid full selection: %s", async (kind) => {
    const input = selection(kind === "over 500" ? 501 : 1);
    const group = input.releaseGroups[0]!;
    if (kind.includes("duplicate"))
      input.releaseGroups.push({
        ...group,
        mbid: kind === "case duplicate" ? group.mbid.toUpperCase() : group.mbid,
        title: kind === "conflicting duplicate" ? "Different claim" : group.title,
      });
    if (kind === "extra root") Object.assign(input, { unknown: true });
    if (kind === "extra group") Object.assign(group, { fetchedAt: nowIso() });
    if (kind === "invalid calendar") group.firstReleaseDate = "1999-02-29";
    expect(verifiedMusicAddInputSchema.safeParse(input).success).toBe(false);
    await expect(register(input)).rejects.toMatchObject({ statusCode: 400 });
    expect(runtime.metadata.fetchProvider).not.toHaveBeenCalled();
    expect(await db.selectFrom("music_add_requests").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    await noCanonical();
  });

  it("concurrent same-actor semantic selection reuses one request and job, including normalized IDs and ordering", async () => {
    const input = selection(3);
    const other = {
      ...input,
      mbid: input.mbid.toUpperCase(),
      releaseGroups: [...input.releaseGroups]
        .reverse()
        .map((group) => ({ ...group, mbid: group.mbid.toUpperCase() })),
    };
    const outcomes = await Promise.all([register(input), register(other), register(input)]);
    expect(new Set(outcomes.map((result) => result.requestId)).size).toBe(1);
    expect(new Set(outcomes.map((result) => result.currentJobId)).size).toBe(1);
    expect(await db.selectFrom("music_add_requests").selectAll().execute()).toHaveLength(1);
    expect(runtime.metadata.fetchProvider).not.toHaveBeenCalled();
  });

  it("one continuation per group applies 500 albums in one final batch", async () => {
    const queued = await register(selection(500));
    const committed = deferred();
    let runs = 0;
    const worker = engine(async () => {
      runs++;
      // Inspect atomicity in one statement. Reading the complete public projection after
      // every continuation repeatedly revalidates the growing witness set in the observer.
      const current = await db
        .selectFrom("music_add_requests")
        .select([
          "status",
          "cursor",
          sql<number>`(select count(*) from artists)`.as("artists"),
          sql<number>`(select count(*) from album_groups)`.as("album_groups"),
          sql<number>`(select count(*) from album_editions)`.as("album_editions"),
          sql<number>`(select count(*) from external_aliases)`.as("external_aliases"),
          sql<number>`(select count(*) from metadata_fields)`.as("metadata_fields"),
          sql<number>`(select count(*) from jobs where type = 'music.resolve-tracks')`.as("track_jobs"),
        ])
        .where("id", "=", queued.requestId)
        .executeTakeFirstOrThrow();
      expect(current.cursor).toBe(runs);
      if (current.status !== "applied") {
        for (const table of ["artists", "album_groups", "album_editions", "external_aliases", "metadata_fields", "track_jobs"] as const)
          expect(Number(current[table])).toBe(0);
      }
      if (runs === 1 || runs === 250)
        expect(await read(queued.requestId)).toMatchObject({ status: "verifying", verified: runs, total: 500 });
      if (current.status === "applied") committed.resolve();
    });
    await worker.start();
    try {
      await Promise.race([
        committed.promise,
        delay(90_000, undefined, { ref: false }).then(() => {
          throw new Error(`Music Add had not committed after ${runs} of 500 continuations`);
        }),
      ]);
    } finally {
      await worker.stop();
    }
    const applied = await read(queued.requestId);
    expect(applied).toMatchObject({ status: "applied", verified: 500, total: 500 });
    expect(applied.result!.albums).toHaveLength(500);
    expect(applied.result!.trackJobs).toBe(500);
    expect(runtime.metadata.fetchProvider).toHaveBeenCalledTimes(500);
    expect(runs).toBe(500);
    expect(
      await db.selectFrom("jobs").selectAll().where("type", "=", "music.add-verify").execute()
    ).toHaveLength(500);
    expect(await db.selectFrom("artists").selectAll().execute()).toHaveLength(1);
    expect(await db.selectFrom("album_groups").selectAll().execute()).toHaveLength(500);
  }, 120_000);

  it("recovers a stale successor after restart and reuses its predecessor's committed witness", async () => {
    const queued = await register(selection(2));
    const first = engine(async () => {
      const current = await read(queued.requestId);
      await db
        .updateTable("jobs")
        .set({ run_at: "2999-01-01T00:00:00.000Z" })
        .where("id", "=", current.currentJobId)
        .execute();
    });
    await first.start();
    await vi.waitFor(
      async () => expect((await first.get(queued.currentJobId!))?.status).toBe("succeeded"),
      { timeout: 5_000 }
    );
    await first.stop();
    const partial = await read(queued.requestId);
    expect(partial).toMatchObject({ verified: 1, total: 2 });
    await noCanonical();
    await db
      .updateTable("jobs")
      .set({
        status: "running",
        run_at: nowIso(),
        worker_id: "fixture-dead-worker",
        execution_generation: 4,
        lease_expires_at: "2000-01-01T00:00:00.000Z",
      })
      .where("id", "=", partial.currentJobId)
      .execute();
    const second = engine();
    expect(await second.recoverAbandoned()).toBe(1);
    await complete(queued.requestId, second);
    expect(runtime.metadata.fetchProvider).toHaveBeenCalledTimes(2);
    expect((await second.get(partial.currentJobId!))?.execution_generation).toBe(5);
  });

  it("cancels in-flight I/O, fences its successor, and resumes with a new revision", async () => {
    const entered = deferred(),
      release = deferred();
    const base = vi.mocked(runtime.metadata.fetchProvider).getMockImplementation()!;
    vi.mocked(runtime.metadata.fetchProvider).mockImplementation(async (...args) => {
      entered.resolve();
      await release.promise;
      return base(...args);
    });
    const queued = await register(selection(2));
    const worker = engine();
    await worker.start();
    await entered.promise;
    const cancelled = await cancelVerifiedMusicAdd(
      db,
      runtime,
      actor,
      queued.requestId,
      randomUUID()
    );
    expect(cancelled.status).toBe("cancelled");
    expect(
      (await db.selectFrom("music_add_requests").selectAll().executeTakeFirstOrThrow()).revision
    ).toBe(2);
    expect((await worker.get(queued.currentJobId!))?.cancel_requested).toBe(1);
    release.resolve();
    await vi.waitFor(
      async () => expect((await worker.get(queued.currentJobId!))?.status).toBe("cancelled"),
      { timeout: 5_000 }
    );
    await worker.stop();
    await noCanonical();
    expect(await db.selectFrom("music_add_witnesses").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("jobs").selectAll().execute()).toHaveLength(1);
    vi.mocked(runtime.metadata.fetchProvider).mockImplementation(base);
    await resumeVerifiedMusicAdd(db, runtime, actor, queued.requestId, randomUUID());
    await complete(queued.requestId);
    expect(
      (await db.selectFrom("music_add_requests").selectAll().executeTakeFirstOrThrow()).revision
    ).toBe(3);
  });

  it("public job cancellation is projected without mutating the request and resumes only terminal work", async () => {
    const queued = await register(selection());
    await expect(
      resumeVerifiedMusicAdd(db, runtime, actor, queued.requestId, randomUUID())
    ).rejects.toMatchObject({ statusCode: 409 });
    await new JobEngine(db).requestCancel(queued.currentJobId!);
    const before = await db.selectFrom("music_add_requests").selectAll().executeTakeFirstOrThrow();
    expect((await read(queued.requestId)).status).toBe("cancelled");
    expect(await db.selectFrom("music_add_requests").selectAll().executeTakeFirstOrThrow()).toEqual(
      before
    );
    await resumeVerifiedMusicAdd(db, runtime, actor, queued.requestId, randomUUID());
    await complete(queued.requestId);
  });

  it.each(["disabled", "role", "Observe", "stored Observe"])(
    "rechecks %s after provider I/O before any witness or canonical write",
    async (mode) => {
      const base = vi.mocked(runtime.metadata.fetchProvider).getMockImplementation()!;
      vi.mocked(runtime.metadata.fetchProvider).mockImplementation(async (...args) => {
        if (mode === "Observe") allowed = false;
        else if (mode === "stored Observe")
          await db
            .updateTable("app_settings")
            .set({ value: "1" })
            .where("key", "=", "runtime.denyAllSideEffects")
            .execute();
        else
          await db
            .updateTable("users")
            .set(mode === "disabled" ? { disabled_at: nowIso() } : { role: "user" })
            .where("id", "=", actor)
            .execute();
        return base(...args);
      });
      const queued = await register(selection());
      await failed(queued.currentJobId!);
      await noCanonical();
      expect(await db.selectFrom("music_add_witnesses").selectAll().execute()).toEqual([]);
      expect(runtime.metadata.fetchProvider).toHaveBeenCalledTimes(1);
      if (!mode.includes("Observe"))
        await expect(read(queued.requestId)).rejects.toMatchObject({ statusCode: 403 });
      const before = await db
        .selectFrom("music_add_requests")
        .selectAll()
        .executeTakeFirstOrThrow();
      await expect(
        cancelVerifiedMusicAdd(db, runtime, actor, queued.requestId, randomUUID())
      ).rejects.toMatchObject({ statusCode: mode.includes("Observe") ? 503 : 403 });
      expect(
        await db.selectFrom("music_add_requests").selectAll().executeTakeFirstOrThrow()
      ).toEqual(before);
    }
  );

  it("Observe refuses registration, cancel and resume but permits current-admin read and list", async () => {
    const queued = await register(selection());
    allowed = false;
    await expect(register(selection())).rejects.toMatchObject({ statusCode: 503 });
    await expect(
      cancelVerifiedMusicAdd(db, runtime, actor, queued.requestId, randomUUID())
    ).rejects.toMatchObject({ statusCode: 503 });
    await new JobEngine(db).requestCancel(queued.currentJobId!);
    await expect(
      resumeVerifiedMusicAdd(db, runtime, actor, queued.requestId, randomUUID())
    ).rejects.toMatchObject({ statusCode: 503 });
    vi.mocked(runtime.authorizeDatabaseMutation).mockClear();
    expect((await read(queued.requestId)).status).toBe("cancelled");
    expect((await listVerifiedMusicAdds(db, actor)).requests).toHaveLength(1);
    expect(runtime.authorizeDatabaseMutation).not.toHaveBeenCalled();
  });

  it("producer intent failure rolls back its durable request without fetching or adopting", async () => {
    vi.spyOn(JobEngine.prototype, "enqueueInTransaction").mockRejectedValue(
      new Error("fixture intent failure")
    );
    await expect(register(selection())).rejects.toMatchObject({ statusCode: 409 });
    expect(await db.selectFrom("music_add_requests").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("music_add_witnesses").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    expect(runtime.metadata.fetchProvider).not.toHaveBeenCalled();
    await noCanonical();
  });

  it("actual engine replay after a lost completion uses the committed receipt without a fresh grant", async () => {
    const queued = await register(selection());
    await fastRetry(queued.currentJobId!);
    let calls = 0;
    const worker = engine(async () => {
      calls++;
      if (calls === 1) {
        allowed = false;
        throw new Error("fixture crash after commit before completion");
      }
    });
    await worker.start();
    await vi.waitFor(
      async () => expect((await worker.get(queued.currentJobId!))?.status).toBe("succeeded"),
      { timeout: 5_000 }
    );
    await worker.stop();
    expect(calls).toBe(2);
    expect((await read(queued.requestId)).status).toBe("applied");
    expect(runtime.metadata.fetchProvider).toHaveBeenCalledTimes(1);
    expect(await db.selectFrom("artists").selectAll().execute()).toHaveLength(1);
    expect(await db.selectFrom("album_groups").selectAll().execute()).toHaveLength(1);
    expect(
      await db.selectFrom("jobs").selectAll().where("type", "=", "music.resolve-tracks").execute()
    ).toHaveLength(1);
    expect(
      await db
        .selectFrom("events")
        .selectAll()
        .where("type", "=", "music.artist.verified-added")
        .execute()
    ).toHaveLength(1);
  });

  it("GET and list enforce current-admin ownership and bound the recovery list to newest 50", async () => {
    const ids: string[] = [];
    for (let index = 0; index < 52; index++) {
      const queued = await register(selection(0));
      ids.push(queued.requestId);
      await db
        .updateTable("music_add_requests")
        .set({ created_at: new Date(Date.UTC(2020, 0, 1, 0, 0, index)).toISOString() })
        .where("id", "=", queued.requestId)
        .execute();
    }
    const other = randomUUID();
    await db
      .insertInto("users")
      .values({
        id: other,
        username: other,
        password_hash: "fixture",
        role: "admin",
        disabled_at: null,
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    await expect(readVerifiedMusicAdd(db, other, ids[0]!)).rejects.toMatchObject({
      statusCode: 404,
    });
    expect((await listVerifiedMusicAdds(db, other)).requests).toEqual([]);
    const before = await db.selectFrom("music_add_requests").selectAll().execute();
    const mutations: string[] = [];
    const guarded = db.withPlugin({
      transformQuery({ node }) {
        if (["UpdateQueryNode", "InsertQueryNode", "DeleteQueryNode"].includes(node.kind))
          mutations.push(node.kind);
        return node;
      },
      async transformResult({ result }) {
        return result;
      },
    });
    expect(
      (await listVerifiedMusicAdds(guarded, actor)).requests.map((entry) => entry.requestId)
    ).toEqual(ids.slice(2).reverse());
    expect((await readVerifiedMusicAdd(guarded, actor, ids[0]!)).requestId).toBe(ids[0]);
    expect(mutations).toEqual([]);
    expect(await db.selectFrom("music_add_requests").selectAll().execute()).toEqual(before);
    await db.updateTable("users").set({ disabled_at: nowIso() }).where("id", "=", actor).execute();
    await expect(listVerifiedMusicAdds(db, actor)).rejects.toMatchObject({ statusCode: 403 });
  });

  it("reverifies expired witnesses with bounded rounds, then fails without partial canonical creation", async () => {
    const base = vi.mocked(runtime.metadata.fetchProvider).getMockImplementation()!;
    vi.mocked(runtime.metadata.fetchProvider).mockImplementation(async (...args) => {
      await expireOthers(args[1].aliasValue!);
      return base(...args);
    });
    const queued = await register(selection(2));
    const worker = engine();
    await worker.start();
    await vi.waitFor(async () => expect((await read(queued.requestId)).status).toBe("failed"), {
      timeout: 10_000,
    });
    await worker.stop();
    await noCanonical();
    const row = await db.selectFrom("music_add_requests").selectAll().executeTakeFirstOrThrow();
    expect(row).toMatchObject({ revision: 4, reverify_rounds: 3, status: "failed" });
    expect(runtime.metadata.fetchProvider).toHaveBeenCalledTimes(5);
    vi.mocked(runtime.metadata.fetchProvider).mockImplementation(base);
    await resumeVerifiedMusicAdd(db, runtime, actor, queued.requestId, randomUUID());
    await complete(queued.requestId);
  });

  it("audit failure rolls back the entire canonical batch, provenance, track jobs and final witness", async () => {
    const queued = await register(selection(2));
    const append = vi
      .spyOn(EventLog.prototype, "append")
      .mockRejectedValue(new Error("fixture audit unavailable /private/token"));
    const worker = engine(async () => {
      const current = await read(queued.requestId);
      await fastRetry(current.currentJobId!);
    });
    await worker.start();
    await vi.waitFor(async () => expect((await read(queued.requestId)).status).toBe("failed"), {
      timeout: 10_000,
    });
    await worker.stop();
    await noCanonical();
    expect(await db.selectFrom("music_add_witnesses").selectAll().execute()).toHaveLength(1);
    expect(await db.selectFrom("events").selectAll().execute()).toEqual([]);
    append.mockRestore();
    await resumeVerifiedMusicAdd(db, runtime, actor, queued.requestId, randomUUID());
    await complete(queued.requestId);
  });

  it("receipt-first replay survives grant revocation, lost job completion and expired evidence without duplicating intents", async () => {
    const queued = await register(selection());
    const applied = await complete(queued.requestId);
    const last = contexts.at(-1)!;
    const jobs = await db.selectFrom("jobs").selectAll().execute();
    const events = await db.selectFrom("events").selectAll().execute();
    await expireOthers("non-matching-fixture");
    allowed = false;
    await db.updateTable("users").set({ disabled_at: nowIso() }).where("id", "=", actor).execute();
    const unfenced: JobContext = {
      jobId: last.jobId,
      payload: last.payload,
      correlationId: last.correlationId,
      signal: last.signal,
      setProgress: last.setProgress,
      setPhase: last.setPhase,
      enqueueChild: last.enqueueChild,
    };
    expect(await executeVerifiedMusicAdd(db, runtime, unfenced)).toEqual(applied);
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual(jobs);
    expect(await db.selectFrom("events").selectAll().execute()).toEqual(events);
    expect(runtime.metadata.fetchProvider).toHaveBeenCalledTimes(1);
    await expect(read(queued.requestId)).rejects.toMatchObject({ statusCode: 403 });
    await db.updateTable("users").set({ disabled_at: null }).where("id", "=", actor).execute();
    expect(await read(queued.requestId)).toEqual(applied);
  });

  it.each([
    "context cursor",
    "context job",
    "revision",
    "input hash",
    "stored resource",
    "receipt hash",
    "incomplete cursor",
  ])(
    "read-only receipt recovery refuses mismatched authority without side effects: %s",
    async (kind) => {
      const queued = await register(selection(2));
      await complete(queued.requestId);
      const last = contexts.at(-1)!;
      const replay = { ...last, payload: { ...(last.payload as Record<string, unknown>) } };
      if (kind === "context cursor") replay.payload.cursor = 0;
      if (kind === "context job") replay.jobId = randomUUID();
      if (kind === "revision") replay.payload.revision = 2;
      if (kind === "input hash") replay.payload.inputHash = "0".repeat(64);
      if (kind === "stored resource")
        await db
          .updateTable("jobs")
          .set({ resource_ref: "music-add:wrong" })
          .where("id", "=", last.jobId)
          .execute();
      if (kind === "receipt hash")
        await db
          .updateTable("music_add_requests")
          .set({ result_hash: "0".repeat(64) })
          .where("id", "=", queued.requestId)
          .execute();
      if (kind === "incomplete cursor")
        await db
          .updateTable("music_add_requests")
          .set({ cursor: 1 })
          .where("id", "=", queued.requestId)
          .execute();
      const snapshot = async () => ({
        requests: await db.selectFrom("music_add_requests").selectAll().execute(),
        jobs: await db.selectFrom("jobs").selectAll().execute(),
        witnesses: await db.selectFrom("music_add_witnesses").selectAll().execute(),
        events: await db.selectFrom("events").selectAll().execute(),
      });
      const before = await snapshot();
      vi.mocked(runtime.authorizeDatabaseMutation).mockClear();
      vi.mocked(runtime.metadata.fetchProvider).mockClear();
      allowed = false;
      await expect(readCommittedVerifiedMusicAdd(db, replay)).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(await snapshot()).toEqual(before);
      expect(runtime.authorizeDatabaseMutation).not.toHaveBeenCalled();
      expect(runtime.metadata.fetchProvider).not.toHaveBeenCalled();
    }
  );

  it("concurrent Add requests converge on aliases while preserving existing manual fields and monitoring", async () => {
    const input = selection(2);
    const existing = await adoptMusicBrainz(
      db,
      { ...input, releaseGroups: [input.releaseGroups[0]!] },
      randomUUID()
    );
    const albumId = existing.albums[0]!.albumId;
    await new MetadataRepository(db).setAlbumDateFields(
      albumId,
      { year: 2000, firstReleaseDate: "2000-03" },
      { provider: "manual" }
    );
    await new MetadataRepository(db).setField(albumId, "title", "Manual title", {
      provider: "manual",
    });
    const beforeAlbum = await db
      .selectFrom("album_groups")
      .selectAll()
      .where("identity_id", "=", albumId)
      .executeTakeFirstOrThrow();
    const beforeFields = await db
      .selectFrom("metadata_fields")
      .selectAll()
      .where("identity_id", "=", albumId)
      .orderBy("field")
      .execute();
    const a = await register(input);
    const b = await register({ ...input, name: "Other reviewed display" });
    const worker = engine();
    await worker.start();
    await vi.waitFor(
      async () => {
        expect((await read(a.requestId)).status).toBe("applied");
        expect((await read(b.requestId)).status).toBe("applied");
      },
      { timeout: 10_000 }
    );
    await worker.stop();
    expect(await db.selectFrom("artists").selectAll().execute()).toHaveLength(1);
    expect(await db.selectFrom("album_groups").selectAll().execute()).toHaveLength(2);
    expect(
      await db
        .selectFrom("album_groups")
        .selectAll()
        .where("identity_id", "=", albumId)
        .executeTakeFirstOrThrow()
    ).toEqual(beforeAlbum);
    expect(
      await db
        .selectFrom("metadata_fields")
        .selectAll()
        .where("identity_id", "=", albumId)
        .orderBy("field")
        .execute()
    ).toEqual(beforeFields);
    expect(
      await db.selectFrom("jobs").selectAll().where("type", "=", "music.resolve-tracks").execute()
    ).toHaveLength(2);
  });

  it("ambiguous existing aliases refuse the whole verified batch", async () => {
    const input = selection(2);
    const music = new MusicRepository(db),
      aliases = new IdentityRepository(db);
    const a = await music.createArtist({ name: "A" }),
      b = await music.createArtist({ name: "B" });
    await aliases.setExternalAlias(a, {
      provider: "musicbrainz",
      namespace: "artist",
      value: input.mbid,
    });
    await aliases.setExternalAlias(b, {
      provider: "musicbrainz",
      namespace: "artist",
      value: input.mbid.toUpperCase(),
    });
    const queued = await register(input);
    const worker = engine(async () => {
      const current = await read(queued.requestId);
      await fastRetry(current.currentJobId!);
    });
    await worker.start();
    await vi.waitFor(async () => expect((await read(queued.requestId)).status).toBe("failed"), {
      timeout: 10_000,
    });
    await worker.stop();
    expect(await db.selectFrom("artists").selectAll().execute()).toHaveLength(2);
    expect(await db.selectFrom("album_groups").selectAll().execute()).toEqual([]);
    expect(
      await db.selectFrom("jobs").selectAll().where("type", "=", "music.resolve-tracks").execute()
    ).toEqual([]);
  });

  it.each([
    "input hash",
    "oversized input",
    "witness hash",
    "future witness",
    "oversized receipt",
    "receipt hash",
  ])("bounds stored evidence and refuses corrupted authority: %s", async (kind) => {
    const queued = await register(selection(kind.includes("witness") ? 2 : 1));
    if (kind.startsWith("receipt") || kind === "oversized receipt")
      await complete(queued.requestId);
    else if (kind.includes("witness")) {
      const worker = engine(async () => {
        const current = await read(queued.requestId);
        await db
          .updateTable("jobs")
          .set({ run_at: "2999-01-01T00:00:00.000Z" })
          .where("id", "=", current.currentJobId)
          .execute();
      });
      await worker.start();
      await vi.waitFor(
        async () => expect((await worker.get(queued.currentJobId!))?.status).toBe("succeeded"),
        { timeout: 5_000 }
      );
      await worker.stop();
      expect((await read(queued.requestId)).verified).toBe(1);
    }
    if (kind === "input hash")
      await db
        .updateTable("music_add_requests")
        .set({ input_hash: "0".repeat(64) })
        .where("id", "=", queued.requestId)
        .execute();
    if (kind === "oversized input")
      await db
        .updateTable("music_add_requests")
        .set({ input_json: "x".repeat(4_000_001) })
        .where("id", "=", queued.requestId)
        .execute();
    if (kind === "oversized receipt")
      await db
        .updateTable("music_add_requests")
        .set({ result_json: "x".repeat(128_001) })
        .where("id", "=", queued.requestId)
        .execute();
    if (kind === "receipt hash")
      await db
        .updateTable("music_add_requests")
        .set({ result_hash: "0".repeat(64) })
        .where("id", "=", queued.requestId)
        .execute();
    if (kind.includes("witness")) {
      const row = await db.selectFrom("music_add_witnesses").selectAll().executeTakeFirstOrThrow();
      const evidence = JSON.parse(row.evidence_json);
      if (kind === "future witness")
        evidence.receivedAt = new Date(Date.now() + 60_000).toISOString();
      await db
        .updateTable("music_add_witnesses")
        .set({
          evidence_json: JSON.stringify(evidence),
          evidence_hash: kind === "witness hash" ? "0".repeat(64) : hash(evidence),
        })
        .execute();
      if (kind === "witness hash") {
        await expect(read(queued.requestId)).rejects.toMatchObject({ statusCode: 409 });
        const partial = await db
          .selectFrom("music_add_requests")
          .selectAll()
          .executeTakeFirstOrThrow();
        await failed(partial.current_job_id!);
        await noCanonical();
      } else {
        const partial = await read(queued.requestId);
        expect(partial.verified).toBe(0);
        await db
          .updateTable("jobs")
          .set({ run_at: nowIso() })
          .where("id", "=", partial.currentJobId)
          .execute();
        await complete(queued.requestId);
        expect(runtime.metadata.fetchProvider).toHaveBeenCalledTimes(3);
      }
    } else await expect(read(queued.requestId)).rejects.toMatchObject({ statusCode: 409 });
  });

  it("refuses jobless or unfenced execution and protects additive migration rollback after admission", async () => {
    const queued = await register(selection());
    const job = await new JobEngine(db).get(queued.currentJobId!);
    await expect(
      executeVerifiedMusicAdd(db, runtime, {
        jobId: job!.id,
        payload: JSON.parse(job!.payload),
        correlationId: job!.correlation_id,
        signal: new AbortController().signal,
        setProgress: async () => undefined,
        setPhase: async () => undefined,
        enqueueChild: async () => randomUUID(),
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(runtime.metadata.fetchProvider).not.toHaveBeenCalled();
    await expect(downgrade(db as unknown as Parameters<typeof downgrade>[0])).rejects.toThrow(
      /backup/
    );
    expect((await read(queued.requestId)).status).toBe("queued");
    expect(name).toMatch(/sqlite|postgres/);
  });
});
