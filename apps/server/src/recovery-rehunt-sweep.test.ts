import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { JOB_EFFECTS } from "./effects/jobEffects.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { queueRehuntOnce } from "./services/stalledDownloadReplace.js";
import { ADULT_ENABLED_KEY } from "./services/adultScope.js";

// Sweep 15-1 / 15-2: a planned re-hunt is actually started, and lists are swept on their interval.
let dbCtx: TestDbContext;
let db: Db;
let runtime: Runtime;
let tmp: string;

const setDenyAll = (on: boolean) =>
  db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: on ? "1" : "0", updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value: on ? "1" : "0" }))
    .execute();

const waitFor = async (jobId: string) => {
  for (let i = 0; i < 500; i++) {
    const job = await runtime.engine.get(jobId);
    if (job?.status === "succeeded" || job?.status === "failed") return job;
    await new Promise((r) => setTimeout(r, 20));
  }
  return runtime.engine.get(jobId);
};

const rehunt = (resourceRef: string, attempts: number, nextAttemptAt: string | null) =>
  db
    .insertInto("recovery_rehunts")
    .values({
      resource_ref: resourceRef,
      representation: null,
      attempts,
      next_attempt_at: nextAttemptAt,
      exhausted_at: null,
      last_reason: "import failed",
      last_category: "import-failed",
      created_at: nowIso(),
      updated_at: nowIso(),
    } as never)
    .execute();

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-rehunt-sweep-"));
  dbCtx = await createSqliteTestDb();
  db = dbCtx.handle.db;
  runtime = createRuntime(db, { dataDir: tmp, pollMs: 20 });
  await runtime.engine.start();
});
afterAll(async () => {
  await runtime.stop();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(async () => {
  await setDenyAll(false);
});

describe("recovery re-hunt sweep", () => {
  it("is an acquisition effect and is refused under deny-all", async () => {
    expect(JOB_EFFECTS["recovery.rehunt-sweep"]).toBe("ACQUISITION");
    expect(JOB_EFFECTS["lists.sweep"]).toBe("EXTERNAL_MUTATION");
    await setDenyAll(true);
    await expect(runtime.engine.enqueue("recovery.rehunt-sweep", null, {})).rejects.toMatchObject({
      code: "EFFECT_DENIED",
    });
    await expect(runtime.engine.enqueue("lists.sweep", null, {})).rejects.toMatchObject({
      code: "EFFECT_DENIED",
    });
  });

  it("queues a search for each due film or episode and clears its due time", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    await rehunt("movie:due-film", 2, past);
    await rehunt("movie:later-film", 1, future);
    await rehunt("audio:due-album", 1, past);

    const job = await waitFor(await runtime.engine.enqueue("recovery.rehunt-sweep", null, {}));
    expect(job?.status).toBe("succeeded");

    const searches = await db
      .selectFrom("jobs")
      .select(["resource_ref", "idempotency_key"])
      .where("type", "=", "acquire.search")
      .execute();
    expect(searches).toEqual([
      expect.objectContaining({ resource_ref: "movie:due-film", idempotency_key: "rehunt:movie:due-film:2" }),
    ]);
    const rows = await db
      .selectFrom("recovery_rehunts")
      .select(["resource_ref", "next_attempt_at"])
      .orderBy("resource_ref")
      .execute();
    expect(rows).toEqual([
      { resource_ref: "audio:due-album", next_attempt_at: past },
      { resource_ref: "movie:due-film", next_attempt_at: null },
      { resource_ref: "movie:later-film", next_attempt_at: future },
    ]);
  });

  it("re-hunts every searchable domain through the same job as its manual re-Hunt", async () => {
    // audit 2026-12-24, finding 4: the sweep used to skip everything but films and episodes
    const past = new Date(Date.now() - 60_000).toISOString();
    const refs = {
      book: "book-work:due-book",
      audiobook: "audiobook-edition:due-audiobook",
      comic: "comic-issue:due-comic",
      season: "season:due-season",
      adult: "adult-scene:due-scene",
      music: "album:due-music-album",
    };
    for (const ref of Object.values(refs)) await rehunt(ref, 1, past);
    await db
      .updateTable("recovery_rehunts")
      .set({ representation: "azw3" })
      .where("resource_ref", "=", refs.book)
      .execute();
    const sweepId = await runtime.engine.enqueue("recovery.rehunt-sweep", null, {});
    const job = await waitFor(sweepId);
    expect(job?.status).toBe("succeeded");
    const sweepCorrelation = (await runtime.engine.get(sweepId))!.correlation_id;

    const queuedFor = async (resourceRef: string) =>
      db.selectFrom("jobs").select(["type", "payload", "idempotency_key", "correlation_id"])
        .where("resource_ref", "=", resourceRef).where("type", "in", ["acquire.search", "books.acquire"]).execute();
    const book = await queuedFor(refs.book);
    expect(book).toHaveLength(1);
    expect(book[0]).toMatchObject({ type: "books.acquire", idempotency_key: `rehunt:${refs.book}:1` });
    expect(JSON.parse(book[0]!.payload!)).toEqual({ resourceRef: refs.book, format: "azw3" });
    for (const ref of [refs.audiobook, refs.comic, refs.season]) {
      const queued = await queuedFor(ref);
      expect(queued.map((row) => row.type), ref).toEqual(["acquire.search"]);
      expect(JSON.parse(queued[0]!.payload!)).toEqual({ resourceRef: ref });
      expect(queued[0]!.correlation_id).toBe(sweepCorrelation);
    }
    // the adult domain is off: its re-hunt and a kind without automatic search stay due, untouched
    expect(await queuedFor(refs.adult)).toEqual([]);
    expect(await queuedFor(refs.music)).toEqual([]);
    const stillDue = await db.selectFrom("recovery_rehunts").select(["resource_ref", "next_attempt_at"])
      .where("resource_ref", "in", [refs.adult, refs.music]).orderBy("resource_ref").execute();
    expect(stillDue).toEqual([
      { resource_ref: refs.adult, next_attempt_at: past },
      { resource_ref: refs.music, next_attempt_at: past },
    ]);

    // with the adult domain on, its re-hunt runs under its own correlation
    await db.insertInto("app_settings").values({ key: ADULT_ENABLED_KEY, value: "1", updated_at: nowIso() })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" })).execute();
    try {
      const adultSweep = await runtime.engine.enqueue("recovery.rehunt-sweep", null, {});
      expect((await waitFor(adultSweep))?.status).toBe("succeeded");
      const adult = await queuedFor(refs.adult);
      expect(adult.map((row) => row.type)).toEqual(["acquire.search"]);
      expect(adult[0]!.correlation_id).not.toBe((await runtime.engine.get(adultSweep))!.correlation_id);
    } finally {
      await db.updateTable("app_settings").set({ value: "0" }).where("key", "=", ADULT_ENABLED_KEY).execute();
    }
    expect(await queuedFor(refs.music)).toEqual([]);
  });

  it("rolls back a denied claim and consumes a sweep snapshot only once", async () => {
    const resourceRef = "episode:due-episode";
    await rehunt(resourceRef, 1, new Date(Date.now() - 60_000).toISOString());
    const snapshot = (await runtime.recovery.dueRehunts()).find((item) => item.resourceRef === resourceRef)!;
    const dispatch = () => queueRehuntOnce(db, snapshot, async (tx) =>
      (await runtime.engine.enqueueInTransaction(tx, "acquire.search", { resourceRef }, { resourceRef })).id
    );
    await setDenyAll(true);
    await expect(dispatch()).rejects.toMatchObject({ code: "EFFECT_DENIED" });
    expect(await runtime.recovery.dueRehunts()).toContainEqual(snapshot);
    await setDenyAll(false);
    const jobId = await dispatch();
    expect(jobId).toBeTruthy();
    expect(await dispatch()).toBeNull();
    expect(await db.selectFrom("jobs").select("id").where("resource_ref", "=", resourceRef)
      .where("type", "=", "acquire.search").execute()).toEqual([{ id: jobId }]);
  });

  it("sweeps import lists without queueing anything when none is due", async () => {
    const job = await waitFor(await runtime.engine.enqueue("lists.sweep", null, {}));
    expect(job?.status).toBe("succeeded");
    expect(
      await db.selectFrom("jobs").select("id").where("type", "=", "lists.sync").execute()
    ).toEqual([]);
  });
});
