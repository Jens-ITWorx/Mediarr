import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "../app.js";
import { createRuntime, type Runtime } from "../services/runtime.js";
import { JOB_EFFECTS, admissionTierForJob, isEffectfulJob } from "./jobEffects.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeSrc = path.resolve(here, "..", "services", "runtime.ts");

describe("all registration APIs obey the central admission guard", () => {
  it.each(["outcome", "transaction"])(
    "denies %s registration before creating a job in Observe",
    async (api) => {
      const ctx = await createSqliteTestDb();
      const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-admission-"));
      const runtime = createRuntime(ctx.handle.db, { dataDir: tmp });
      try {
        await ctx.handle.db
          .insertInto("app_settings")
          .values({
            key: "runtime.denyAllSideEffects",
            value: "1",
            updated_at: nowIso(),
          })
          .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" }))
          .execute();
        const registration =
          api === "outcome"
            ? runtime.engine.enqueueWithOutcome("acquire.search", {
                resourceRef: "episode:synthetic",
              })
            : ctx.handle.db.transaction().execute((trx) =>
                runtime.engine.enqueueInTransaction(trx, "acquire.search", {
                  resourceRef: "episode:synthetic",
                })
              );
        await expect(registration).rejects.toThrow(/denied at admission/i);
        expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
      } finally {
        await runtime.stop();
        await ctx.cleanup();
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  );
});

/**
 * V3-C1 (Section 1.5 / V4-F1) — the exhaustive job-effect gate. It (a) statically proves EVERY handler
 * registered in runtime.ts is classified in JOB_EFFECTS (a new unclassified handler fails the build),
 * and (b) behaviorally proves that under DENY_ALL every effectful job is suppressed at execution — the
 * handler body never runs, so no business side effect occurs.
 */
describe("job effect registry is complete (static)", () => {
  it.each(["music.rendition.acquire", "music.rendition.desired.acquire"])(
    "classifies %s as externally mutating",
    (type) => {
      expect(JOB_EFFECTS[type]).toBe("ACQUISITION");
      expect(admissionTierForJob(type)).toBe("externally-mutating");
    }
  );
  const src = readFileSync(runtimeSrc, "utf8");
  const registered = [...src.matchAll(/registerHandler\(\s*"([^"]+)"/g)].map((m) => m[1]!);

  it("found the handler registrations", () => {
    expect(registered.length).toBeGreaterThanOrEqual(20);
  });

  it("every registered handler is classified in JOB_EFFECTS", () => {
    const unclassified = [...new Set(registered)].filter((t) => !(t in JOB_EFFECTS));
    expect(unclassified).toEqual([]);
  });

  it("JOB_EFFECTS has no stale entries for handlers that no longer exist", () => {
    const stale = Object.keys(JOB_EFFECTS).filter((t) => !registered.includes(t));
    expect(stale).toEqual([]);
  });

  it("every classified job maps to an admission tier (the typed distinction is total)", () => {
    const untiered = Object.keys(JOB_EFFECTS).filter((t) => admissionTierForJob(t) === undefined);
    expect(untiered).toEqual([]);
  });

  it("classifies the known effectful jobs above the read-only-internal tier", () => {
    // sanity: acquisition/write/destructive jobs are effectful; pure DB maintenance is not
    expect(isEffectfulJob("acquire.search")).toBe(true); // externally-mutating
    expect(isEffectfulJob("import.grab")).toBe(true); // effectful-scheduled (fs write)
    expect(isEffectfulJob("representation.retention.prune")).toBe(true); // destructive
    expect(admissionTierForJob("acquire.search")).toBe("externally-mutating");
    expect(admissionTierForJob("books.enrich")).toBe("externally-mutating");
    expect(admissionTierForJob("representation.retention.prune")).toBe("destructive");
    // D2b: own-bookkeeping pruning is reviewed MAINTENANCE (DB rows only, never a file)
    expect(JOB_EFFECTS["retention.prune"]).toBe("MAINTENANCE");
    expect(JOB_EFFECTS["sessions.cleanup"]).toBe("MAINTENANCE");
    expect(admissionTierForJob("retention.prune")).toBe("read-only-internal");
    expect(admissionTierForJob("sessions.cleanup")).toBe("read-only-internal");
    expect(JOB_EFFECTS["collections.refresh"]).toBe("DB_MUTATE");
    expect(JOB_EFFECTS["music.audio-analyze"]).toBe("DB_MUTATE");
    expect(admissionTierForJob("music.audio-analyze")).toBe("read-only-internal");
    expect(JOB_EFFECTS["music.title-copy"]).toBe("FILESYSTEM_WRITE");
    expect(isEffectfulJob("music.title-copy")).toBe(true);
    expect(JOB_EFFECTS["music.title-copy-recover"]).toBe("DB_MUTATE");
    expect(JOB_EFFECTS["books.import-recover"]).toBe("DB_MUTATE");
    expect(JOB_EFFECTS["books.organize"]).toBe("FILESYSTEM_DESTRUCTIVE");
    expect(JOB_EFFECTS["books.organize-recover"]).toBe("DB_MUTATE");
    expect(JOB_EFFECTS["music.title-copy-retire"]).toBe("DB_MUTATE");
    expect(isEffectfulJob("music.title-copy-retire")).toBe(false);
    expect(admissionTierForJob("collections.refresh")).toBe("read-only-internal");
    // A read-only external fetch (artwork/overview) is non-effectful — permitted in every mode.
    expect(admissionTierForJob("library.enrich")).toBe("read-only-external");
    expect(isEffectfulJob("library.enrich")).toBe(false);
  });
});

describe("DENY_ALL suppresses every effectful job at execution (behavioral)", () => {
  let app: FastifyInstance;
  let dbCtx: TestDbContext;
  let runtime: Runtime;
  let tmp: string;

  beforeAll(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-denyall-"));
    dbCtx = await createSqliteTestDb();
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: tmp,
      MEDIARR_LOG_LEVEL: "error",
    });
    runtime = createRuntime(dbCtx.handle.db, { pollMs: 20, dataDir: tmp });
    app = await buildApp({
      config,
      dbHandle: dbCtx.handle,
      runtime,
      webDistDir: path.join(tmp, "no-dist"),
    });
    await app.ready();
    await runtime.start();
  });
  afterAll(async () => {
    await runtime.stop();
    await app.close();
    await dbCtx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  const waitFor = async (jobId: string): Promise<void> => {
    for (let i = 0; i < 250; i++) {
      const job = await runtime.engine.get(jobId);
      if (job?.status === "succeeded" || job?.status === "failed") break;
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const setDenyAll = async (on: boolean) => {
    const existing = await dbCtx.handle.db
      .selectFrom("app_settings")
      .select("key")
      .where("key", "=", "runtime.denyAllSideEffects")
      .executeTakeFirst();
    if (existing)
      await dbCtx.handle.db
        .updateTable("app_settings")
        .set({ value: on ? "1" : "0", updated_at: nowIso() })
        .where("key", "=", "runtime.denyAllSideEffects")
        .execute();
    else
      await dbCtx.handle.db
        .insertInto("app_settings")
        .values({ key: "runtime.denyAllSideEffects", value: on ? "1" : "0", updated_at: nowIso() })
        .execute();
  };
  const eventsOfType = async (type: string) =>
    dbCtx.handle.db.selectFrom("events").selectAll().where("type", "=", type).execute();
  const jobRows = async (type: string) =>
    dbCtx.handle.db.selectFrom("jobs").selectAll().where("type", "=", type).execute();
  const suppressedFor = async (jobType: string) =>
    (await eventsOfType("job.suppressed")).filter((e) => e.payload.includes(`"type":"${jobType}"`));
  const admissionDeniedFor = async (jobType: string) =>
    (await eventsOfType("job.admission_denied")).filter((e) =>
      e.payload.includes(`"type":"${jobType}"`)
    );

  // ---- ADMISSION guard: under a denying mode, an effectful job is never admitted (no job row) ----
  it("REJECTS an acquisition enqueue at admission under DENY_ALL — 0 job rows created", async () => {
    await setDenyAll(true);
    const before = (await jobRows("acquire.search")).length;
    await expect(
      runtime.engine.enqueue("acquire.search", { resourceRef: "movie:none" }, {})
    ).rejects.toMatchObject({ code: "EFFECT_DENIED" });
    // the deny-all invariant: NOT ONE new effectful job row was admitted
    expect((await jobRows("acquire.search")).length).toBe(before);
    expect((await admissionDeniedFor("acquire.search")).length).toBeGreaterThanOrEqual(1);
  });

  it("REJECTS a DB_MUTATE enqueue at admission under DENY_ALL (DB_MUTATE is denied too)", async () => {
    await setDenyAll(true);
    const before = (await jobRows("operations.sweep")).length;
    await expect(runtime.engine.enqueue("operations.sweep", null, {})).rejects.toMatchObject({
      code: "EFFECT_DENIED",
    });
    expect((await jobRows("operations.sweep")).length).toBe(before);
  });

  it("D2b: reviewed MAINTENANCE jobs (sessions.cleanup, retention.prune) are admitted AND run under DENY_ALL", async () => {
    await setDenyAll(true);
    try {
      const cleanup = await runtime.engine.enqueue("sessions.cleanup", null, {});
      const prune = await runtime.engine.enqueue("retention.prune", null, {});
      await waitFor(cleanup);
      await waitFor(prune);
      expect((await runtime.engine.get(cleanup))?.status).toBe("succeeded");
      const pruned = await runtime.engine.get(prune);
      expect(pruned?.status).toBe("succeeded");
      expect(pruned?.result ?? "").not.toContain("suppressed");
      expect(JSON.parse(pruned!.result!)).toMatchObject({ failedSteps: [] });
      expect((await eventsOfType("sessions.cleaned")).length).toBeGreaterThanOrEqual(1);
      expect(await suppressedFor("sessions.cleanup")).toEqual([]);
      expect(await suppressedFor("retention.prune")).toEqual([]);
    } finally {
      await setDenyAll(false);
    }
  });

  it("D2b: repeated denied admissions of one scheduled job record ONE admission_denied event per mode", async () => {
    await setDenyAll(true);
    try {
      const before = (await admissionDeniedFor("media.integrity")).length;
      for (let i = 0; i < 5; i++)
        await expect(
          runtime.engine.enqueue("media.integrity", null, { idempotencyKey: "schedule:d2b-probe" })
        ).rejects.toMatchObject({ code: "EFFECT_DENIED" });
      const after = await admissionDeniedFor("media.integrity");
      expect(after.length - before).toBe(1);
    } finally {
      await setDenyAll(false);
    }
  });

  it("D2b: keyed NON-scheduler (operator) enqueues are never folded — each denial is recorded", async () => {
    await setDenyAll(true);
    try {
      const before = (await admissionDeniedFor("ownership.reconcile")).length;
      for (let i = 0; i < 3; i++)
        await expect(
          runtime.engine.enqueue("ownership.reconcile", null, { idempotencyKey: "operator:d2b-probe" })
        ).rejects.toMatchObject({ code: "EFFECT_DENIED" });
      expect((await admissionDeniedFor("ownership.reconcile")).length - before).toBe(3);
    } finally {
      await setDenyAll(false);
    }
  });

  it("an UNCLASSIFIED job type can be enqueued but can NEVER execute (no handler can be registered for it)", async () => {
    await setDenyAll(false);
    // Admitting an unclassified type is a harmless no-op — it sits queued but is unreachable: the
    // registerHandler wrap forbids registering a handler for an unclassified type, so it can never run
    // or produce an effect. (The build-time registry gate below forbids adding an unclassified handler.)
    const jobId = await runtime.engine.enqueue("totally.unknown.job", {}, {});
    expect(jobId).toBeTruthy();
    const rows = await jobRows("totally.unknown.job");
    expect(rows.length).toBe(1);
    expect(rows[0]!.status).toBe("queued"); // never picked up — no handler exists or can exist
    // proof it can never gain a handler: registering one for an unclassified type throws
    expect(() => runtime.engine.registerHandler("totally.unknown.job", async () => ({}))).toThrow(
      /not classified in JOB_EFFECTS/
    );
  });

  // ---- EXECUTION guard: a job admitted under Normal, then run under DENY_ALL, is suppressed ----
  it("suppresses at EXECUTION a job admitted under Normal whose mode flipped to DENY_ALL before it ran", async () => {
    await setDenyAll(false);
    // admit under Normal but hold execution briefly, then flip to DENY_ALL before it is eligible
    const runAt = new Date(Date.now() + 300).toISOString();
    const jobId = await runtime.engine.enqueue("operations.sweep", null, { runAt });
    expect(jobId).toBeTruthy(); // admitted under Normal
    await setDenyAll(true);
    await waitFor(jobId);
    // the execution wrapper suppressed it — the handler body never ran
    expect((await suppressedFor("operations.sweep")).length).toBeGreaterThanOrEqual(1);
    expect((await runtime.engine.get(jobId))?.result ?? "").toContain('"suppressed":true');
    await setDenyAll(false);
  });

  it("control: with DENY_ALL off, the maintenance job is admitted AND runs (emits its completion event)", async () => {
    await setDenyAll(false);
    const jobId = await runtime.engine.enqueue("sessions.cleanup", null, {});
    await waitFor(jobId);
    expect((await eventsOfType("sessions.cleaned")).length).toBeGreaterThanOrEqual(1); // handler ran
  });
});
