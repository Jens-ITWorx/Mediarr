import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { JOB_EFFECTS } from "./effects/jobEffects.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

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

  it("sweeps import lists without queueing anything when none is due", async () => {
    const job = await waitFor(await runtime.engine.enqueue("lists.sweep", null, {}));
    expect(job?.status).toBe("succeeded");
    expect(
      await db.selectFrom("jobs").select("id").where("type", "=", "lists.sync").execute()
    ).toEqual([]);
  });
});
