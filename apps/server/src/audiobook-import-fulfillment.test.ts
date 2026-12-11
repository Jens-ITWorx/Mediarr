import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { FastifyInstance } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import {
  audiobookImportBinding,
  type AudioProbeRunner,
  type FfmpegRunner,
} from "@mediarr/audiobooks";
import { loadConfig } from "@mediarr/config";
import { nowIso, sql, type Db } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { EffectBroker } from "@mediarr/effects";
import { ImportExecutor } from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

const probeResult = JSON.stringify({
  format: { format_name: "mp3", duration: "60", bit_rate: "128000", tags: {} },
  streams: [{ codec_type: "audio", codec_name: "mp3", channels: 2, duration: "60", tags: {} }],
  chapters: [],
});

afterEach(() => {
  // Vitest can time out before the fixture's asynchronous teardown runs.
  vi.restoreAllMocks();
});

type Fixture = {
  app: FastifyInstance;
  cookie: string;
  db: Db;
  dir: string;
  runtime: Runtime;
};

async function withRuntime(
  probeRunner: AudioProbeRunner,
  test: (fixture: Fixture) => Promise<void>,
  ffmpeg?: FfmpegRunner
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-audiobook-fulfillment-"));
  const ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const runtime = createRuntime(db, {
    pollMs: 20,
    dataDir: dir,
    audiobookProbeRunner: probeRunner,
    ...(ffmpeg ? { audiobookFfmpeg: ffmpeg } : {}),
  });
  let app: FastifyInstance | undefined;
  const eventLoopDelay = monitorEventLoopDelay();
  eventLoopDelay.enable();
  try {
    app = await buildApp({
      config: loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: dir,
        MEDIARR_LOG_LEVEL: "error",
      }),
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(dir, "no-dist"),
    });
    await app.ready();
    await runtime.start();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    expect(setup.statusCode, setup.body).toBe(200);
    const cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
    const normal = await app.inject({
      method: "PUT",
      url: "/api/v1/operations/observe",
      headers: { cookie },
      payload: { enabled: false },
    });
    expect(normal.statusCode, normal.body).toBe(200);
    await test({ app, cookie, db, dir, runtime });
  } catch (error) {
    // Preserve the engine's actual state before fixture teardown removes the failed witness.
    try {
      console.error(
        JSON.stringify({
          diagnostic: "audiobook-fulfillment-job-state",
          memory: process.memoryUsage(),
          resources: process.resourceUsage(),
          maximumEventLoopDelayMs: Math.round(eventLoopDelay.max / 1_000_000),
          jobs: await db
            .selectFrom("jobs")
            .select([
              "id",
              "type",
              "status",
              "phase",
              "attempt",
              "run_at",
              "waiting_reason",
              "error",
              "queued_at",
              "started_at",
              "finished_at",
              "lease_expires_at",
              "heartbeat_at",
              "execution_generation",
            ])
            .orderBy("queued_at")
            .execute(),
          leases: await db
            .selectFrom("resource_leases")
            .select([
              "job_id",
              "execution_generation",
              "resource_class",
              "acquired_at",
              "expires_at",
              "released_at",
            ])
            .execute(),
          eventTypes: await db.selectFrom("events").select("type").execute(),
        })
      );
    } catch {
      console.error(
        "Audiobook fulfillment diagnostic state unavailable; preserving original error"
      );
    }
    throw error;
  } finally {
    eventLoopDelay.disable();
    await runtime.stop();
    if (app) await app.close();
    await ctx.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function addEdition(
  fixture: Fixture,
  title: string,
  expectedPartCount?: number,
  totalDurationSeconds?: number
) {
  const response = await fixture.app.inject({
    method: "POST",
    url: "/api/v1/audiobooks",
    headers: { cookie: fixture.cookie },
    payload: {
      author: "Synthetic Fulfillment Author",
      title,
      narrators: ["Synthetic Narrator"],
      language: "en",
      ...(expectedPartCount ? { expectedPartCount } : {}),
      ...(totalDurationSeconds === undefined ? {} : { totalDurationSeconds }),
    },
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json().editionId as string;
}

async function enqueueImport(fixture: Fixture, editionId: string, sourceFile: string) {
  const response = await fixture.app.inject({
    method: "POST",
    url: `/api/v1/audiobooks/${editionId}/import`,
    headers: { cookie: fixture.cookie },
    payload: { sourceFiles: [sourceFile] },
  });
  expect(response.statusCode, response.body).toBe(202);
  return response.json().jobId as string;
}

async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 10_000);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function waitForTerminal(runtime: Runtime, jobId: string) {
  return bounded(
    (async () => {
      for (;;) {
        const job = await runtime.engine.get(jobId);
        if (job?.status === "succeeded" || job?.status === "failed" || job?.status === "cancelled")
          return job;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    })(),
    `audiobook import job ${jobId}`
  );
}

it("does not persist incomplete representation or parts after Observe begins during a real import job", async () => {
  let entered!: () => void;
  const probeEntered = new Promise<void>((resolve) => {
    entered = resolve;
  });
  let resume!: () => void;
  const heldProbe = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const probeRunner: AudioProbeRunner = async () => {
    entered();
    await heldProbe;
    return probeResult;
  };
  try {
    await withRuntime(probeRunner, async (fixture) => {
      const sourceDir = path.join(fixture.dir, "staging");
      mkdirSync(sourceDir);
      const source = path.join(sourceDir, "part-1.mp3");
      const sourceBytes = "synthetic incomplete audio";
      writeFileSync(source, sourceBytes);
      const editionId = await addEdition(fixture, "Incomplete Synthetic Work", 2);
      const jobId = await enqueueImport(fixture, editionId, source);

      // Reaching this callback proves the real worker passed its entry EffectBroker gate.
      await bounded(probeEntered, "incomplete audiobook probe");
      expect((await fixture.runtime.engine.get(jobId))?.status).toBe("running");
      await fixture.db
        .insertInto("app_settings")
        .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
        .onConflict((conflict) =>
          conflict.column("key").doUpdateSet({ value: "1", updated_at: nowIso() })
        )
        .execute();
      resume();
      await waitForTerminal(fixture.runtime, jobId);

      expect({
        source: readFileSync(source, "utf8"),
        representations: await fixture.db
          .selectFrom("audiobook_representations")
          .select("id")
          .where("edition_identity_id", "=", editionId)
          .execute(),
        parts: await fixture.db.selectFrom("audiobook_parts").select("id").execute(),
        assets: await fixture.db.selectFrom("file_assets").select("id").execute(),
      }).toEqual({ source: sourceBytes, representations: [], parts: [], assets: [] });
    });
  } finally {
    resume();
  }
}, 30_000);

it("holds domain and inventory effects when Observe begins at journal completion", async () => {
  await withRuntime(
    async () => probeResult,
    async (fixture) => {
      const sourceDir = path.join(fixture.dir, "staging");
      mkdirSync(sourceDir);
      const source = path.join(sourceDir, "complete.mp3");
      writeFileSync(source, "synthetic complete audio");
      const editionId = await addEdition(fixture, "Completed Journal Synthetic Work");
      await fixture.db
        .insertInto("app_settings")
        .values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: nowIso() })
        .onConflict((conflict) =>
          conflict.column("key").doUpdateSet({ value: "0", updated_at: nowIso() })
        )
        .execute();
      await sql
        .raw(
          `
      CREATE TRIGGER audiobook_complete_observe
      AFTER UPDATE OF status ON import_plans
      WHEN NEW.status = 'completed'
      BEGIN
        UPDATE app_settings
        SET value = '1', updated_at = CURRENT_TIMESTAMP
        WHERE key = 'runtime.denyAllSideEffects';
      END
    `
        )
        .execute(fixture.db);

      const jobId = await enqueueImport(fixture, editionId, source);
      await waitForTerminal(fixture.runtime, jobId);
      const observe = await fixture.db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", "runtime.denyAllSideEffects")
        .executeTakeFirstOrThrow();
      expect(observe.value).toBe("1");

      // Physical placement and its durable journal already completed before the trigger flipped mode.
      // The fulfillment step must remain recoverable without claiming inventory or domain completion.
      const plans = await fixture.db.selectFrom("import_plans").selectAll().execute();
      expect(plans).toHaveLength(1);
      expect(plans[0]!.status).toBe("completed");
      const operations = await fixture.db
        .selectFrom("file_operations")
        .select(["plan_id", "state"])
        .where("plan_id", "=", plans[0]!.id)
        .execute();
      expect(operations.length).toBeGreaterThan(0);
      expect(operations.every((operation) => operation.state === "done")).toBe(true);
      const plan = JSON.parse(plans[0]!.plan) as { files: { targetPath: string }[] };
      expect(plan.files.length).toBeGreaterThan(0);
      for (const file of plan.files) expect(existsSync(file.targetPath)).toBe(true);

      expect({
        assets: await fixture.db.selectFrom("file_assets").select("id").execute(),
        physicalFiles: await fixture.db.selectFrom("physical_files").select("id").execute(),
        claims: await fixture.db.selectFrom("ownership_claims").select("id").execute(),
        representations: await fixture.db
          .selectFrom("audiobook_representations")
          .select("id")
          .where("edition_identity_id", "=", editionId)
          .execute(),
        parts: await fixture.db.selectFrom("audiobook_parts").select("id").execute(),
        chapters: await fixture.db
          .selectFrom("audiobook_chapters")
          .select("id")
          .where("edition_identity_id", "=", editionId)
          .execute(),
      }).toEqual({
        assets: [],
        physicalFiles: [],
        claims: [],
        representations: [],
        parts: [],
        chapters: [],
      });
    }
  );
}, 30_000);

async function setObserve(fixture: Fixture, on: boolean) {
  await fixture.db
    .insertInto("app_settings")
    .values({
      key: "runtime.denyAllSideEffects",
      value: on ? "1" : "0",
      updated_at: nowIso(),
    })
    .onConflict((conflict) =>
      conflict.column("key").doUpdateSet({ value: on ? "1" : "0", updated_at: nowIso() })
    )
    .execute();
}

async function preparePending(fixture: Fixture, title: string, totalDurationSeconds?: number) {
  const sourceDir = path.join(fixture.dir, "staging");
  mkdirSync(sourceDir);
  const source = path.join(sourceDir, "complete.mp3");
  writeFileSync(source, `synthetic audio for ${title}`);
  const editionId = await addEdition(fixture, title, undefined, totalDurationSeconds);
  await setObserve(fixture, false);
  await sql
    .raw(
      `
    CREATE TRIGGER audiobook_complete_observe
    AFTER UPDATE OF status ON import_plans
    WHEN NEW.status = 'completed'
    BEGIN
      UPDATE app_settings SET value = '1', updated_at = CURRENT_TIMESTAMP
      WHERE key = 'runtime.denyAllSideEffects';
    END
  `
    )
    .execute(fixture.db);
  const jobId = await enqueueImport(fixture, editionId, source);
  await waitForTerminal(fixture.runtime, jobId);
  expect(
    (
      await fixture.db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", "runtime.denyAllSideEffects")
        .executeTakeFirstOrThrow()
    ).value
  ).toBe("1");
  const intent = await fixture.db
    .selectFrom("audiobook_import_fulfillments")
    .selectAll()
    .where("edition_identity_id", "=", editionId)
    .executeTakeFirstOrThrow();
  expect(intent.status).toBe("pending");
  const journal = await fixture.db
    .selectFrom("import_plans")
    .selectAll()
    .where("id", "=", intent.plan_id)
    .executeTakeFirstOrThrow();
  expect(journal.status).toBe("completed");
  const plan = JSON.parse(journal.plan) as { files: { targetPath: string }[] };
  const operations = await fixture.db
    .selectFrom("file_operations")
    .selectAll()
    .where("plan_id", "=", intent.plan_id)
    .orderBy("step_index")
    .execute();
  expect(operations.length).toBeGreaterThan(0);
  expect(operations.every((operation) => operation.state === "done")).toBe(true);
  const targets = plan.files.map((file) => file.targetPath);
  for (const target of targets) expect(existsSync(target)).toBe(true);
  return { editionId, planId: intent.plan_id, targets, operations };
}

async function recover(fixture: Fixture, editionId: string, planId: string) {
  return fixture.app.inject({
    method: "POST",
    url: `/api/v1/audiobooks/${editionId}/import-fulfillments/${planId}/recover`,
    headers: { cookie: fixture.cookie },
    payload: {},
  });
}

async function prepareGeneratedPending(fixture: Fixture) {
  const sourceDir = path.join(fixture.dir, "staging");
  mkdirSync(sourceDir);
  const incoming = path.join(sourceDir, "original.mp3");
  writeFileSync(incoming, "synthetic generated recovery original\n");
  const editionId = await addEdition(fixture, "Actual Generated Recovery");
  await setObserve(fixture, false);
  const imported = await waitForTerminal(
    fixture.runtime,
    await enqueueImport(fixture, editionId, incoming)
  );
  expect(imported?.status).toBe("succeeded");
  const original = await fixture.db
    .selectFrom("audiobook_representations")
    .selectAll()
    .where("edition_identity_id", "=", editionId)
    .executeTakeFirstOrThrow();
  await sql`create trigger fail_generated_api before insert on audiobook_representations
    when new.source = 'generated' begin select raise(abort, 'private generated API fixture'); end`.execute(
    fixture.db
  );
  const response = await fixture.app.inject({
    method: "POST",
    url: `/api/v1/audiobooks/${editionId}/representations/${original.id}/m4b`,
    headers: { cookie: fixture.cookie },
    payload: { recycleSources: false },
  });
  expect(response.statusCode, response.body).toBe(202);
  const generated = await waitForTerminal(fixture.runtime, response.json().jobId);
  expect(generated?.status).toBe("succeeded");
  const result = JSON.parse(generated!.result!) as {
    status: string;
    fulfillmentPlanId: string;
    file: string;
  };
  expect(result.status).toBe("review");
  expect(result.fulfillmentPlanId).toEqual(expect.any(String));
  expect(readFileSync(result.file, "utf8")).toBe("synthetic generated API output\n");
  await sql`drop trigger fail_generated_api`.execute(fixture.db);
  const intent = await fixture.db
    .selectFrom("audiobook_import_fulfillments")
    .selectAll()
    .where("plan_id", "=", result.fulfillmentPlanId)
    .executeTakeFirstOrThrow();
  expect(intent.status).toBe("pending");
  expect(JSON.parse(intent.payload)).toMatchObject({ purpose: "generated-m4b", bindingVersion: 2 });
  const operations = await fixture.db
    .selectFrom("file_operations")
    .selectAll()
    .where("plan_id", "=", result.fulfillmentPlanId)
    .orderBy("step_index")
    .execute();
  expect(operations.every((o) => o.state === "done")).toBe(true);
  return { editionId, planId: result.fulfillmentPlanId, targets: [result.file], operations };
}

const generatedProbe: AudioProbeRunner = async (file) =>
  JSON.stringify({
    format: {
      format_name: file.endsWith(".m4b") ? "mov,mp4,m4a" : "mp3",
      duration: "60",
      tags: {
        track: "1",
        disc: "1",
        ...(file.endsWith(".m4b")
          ? {
              title: "Actual Generated Recovery",
              album: "Actual Generated Recovery",
              artist: "Synthetic Fulfillment Author",
              album_artist: "Synthetic Fulfillment Author",
              composer: "Synthetic Narrator",
            }
          : {}),
      },
    },
    streams: [{ codec_type: "audio", codec_name: file.endsWith(".m4b") ? "aac" : "mp3" }],
    chapters: [],
  });
const generatedFfmpeg: FfmpegRunner = async (args) => {
  if (args.includes("-version")) return { code: 0, stdout: "ffmpeg version fixture", stderr: "" };
  if (args.includes("-xerror")) {
    expect(args.slice(-3)).toEqual(["-f", "null", "-"]);
    expect(readFileSync(args[args.indexOf("-i") + 1]!, "utf8")).toBe(
      "synthetic generated API output\n"
    );
    return { code: 0, stdout: "", stderr: "" };
  }
  writeFileSync(args.at(-1)!, "synthetic generated API output\n");
  return { code: 0, stdout: "", stderr: "" };
};

it("runs actual queued M4B placement then lists and recovers only generated metadata through HTTP", async () => {
  await withRuntime(
    generatedProbe,
    async (fixture) => {
      const pending = await prepareGeneratedPending(fixture);
      await fixture.runtime.engine.stop();
      const before = await chapterRecoverySnapshot(fixture, pending);
      const execute = vi.spyOn(ImportExecutor.prototype, "execute");
      const list = await fixture.app.inject({
        url: `/api/v1/audiobooks/${pending.editionId}/import-fulfillments`,
        headers: { cookie: fixture.cookie },
      });
      expect(list.statusCode, list.body).toBe(200);
      expect(await chapterRecoverySnapshot(fixture, pending)).toEqual(before);
      const row = list
        .json()
        .fulfillments.find((r: { planId: string }) => r.planId === pending.planId);
      expect(row).toMatchObject({
        status: "pending",
        journalStatus: "completed",
        purpose: "generated-m4b",
        generation: {
          sourcePolicy: "retain",
          sourceRepresentation: "present",
          sourceCount: 1,
          notRecordedCount: 1,
          plannedCount: 0,
          recycledCount: 0,
          restoredCount: 0,
          purgedCount: 0,
          uncertainCount: 0,
        },
      });
      expect(row.generation.revision).toMatch(/^[a-f0-9]{64}$/);
      const recovered = await recover(fixture, pending.editionId, pending.planId);
      expect(recovered.statusCode, recovered.body).toBe(200);
      expect(Object.keys(recovered.json()).sort()).toEqual(
        ["representationId", "chapterCount", "files", "purpose"].sort()
      );
      expect(recovered.json().purpose).toBe("generated-m4b");
      const after = await chapterRecoverySnapshot(fixture, pending);
      expect(after.domain.representations.filter((r) => r.source === "generated")).toHaveLength(1);
      expect(after.objects).toEqual(before.objects);
      expect(after.journal).toEqual(before.journal);
      expect(after.operations).toEqual(before.operations);
      const replay = await recover(fixture, pending.editionId, pending.planId);
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json()).toEqual(recovered.json());
      expect(await chapterRecoverySnapshot(fixture, pending)).toEqual(after);
      expect(execute).not.toHaveBeenCalled();
      expect(await fixture.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
      execute.mockRestore();
    },
    generatedFfmpeg
  );
}, 30_000);

it.each(["before-write", "last-grant"] as const)(
  "holds a generated chapter authority at %s and releases ordinary editing after recovery",
  async (phase) => {
    await withRuntime(
      generatedProbe,
      async (fixture) => {
        const pending = await prepareGeneratedPending(fixture);
        await fixture.runtime.engine.stop();
        if (phase === "last-grant") {
          const completed = await recover(fixture, pending.editionId, pending.planId);
          expect(completed.statusCode, completed.body).toBe(200);
        }
        const before = await chapterRecoverySnapshot(fixture, pending);
        const authorize = fixture.runtime.audiobookImports.authorizeMetadata;
        let grants = 0;
        const spy = vi
          .spyOn(fixture.runtime.audiobookImports, "authorizeMetadata")
          .mockImplementation(async (trx) => {
            const grant = await authorize(trx);
            if (phase === "last-grant" && ++grants === 3) {
              expect(trx?.isTransaction).toBe(true);
              await trx!
                .updateTable("audiobook_import_fulfillments")
                .set({ status: "pending", representation_id: null, completed_at: null })
                .where("plan_id", "=", pending.planId)
                .execute();
            }
            return grant;
          });
        const put = () =>
          fixture.app.inject({
            method: "PUT",
            url: `/api/v1/audiobooks/${pending.editionId}/chapters`,
            headers: { cookie: fixture.cookie },
            payload: {
              chapters: [
                { idx: 0, title: "Current manual chapter", startSeconds: 0, endSeconds: 60 },
              ],
            },
          });
        try {
          const held = await put();
          expect(held.statusCode, held.body).toBe(409);
          expect(await chapterRecoverySnapshot(fixture, pending)).toEqual(before);
          if (phase === "last-grant") expect(grants).toBe(3);
        } finally {
          spy.mockRestore();
        }
        if (phase === "before-write") {
          const completed = await recover(fixture, pending.editionId, pending.planId);
          expect(completed.statusCode, completed.body).toBe(200);
        }
        const changed = await put();
        expect(changed.statusCode, changed.body).toBe(200);
        expect(changed.json().chapters).toMatchObject([{ title: "Current manual chapter" }]);
      },
      generatedFfmpeg
    );
  },
  30_000
);

it("rolls back generated attachment when the signed actor loses admin at the final real grant", async () => {
  await withRuntime(
    generatedProbe,
    async (fixture) => {
      const pending = await prepareGeneratedPending(fixture);
      await fixture.runtime.engine.stop();
      const before = await chapterRecoverySnapshot(fixture, pending);
      const actor = await fixture.db
        .selectFrom("users")
        .selectAll()
        .where("username", "=", "admin")
        .executeTakeFirstOrThrow();
      const authorize = fixture.runtime.audiobookImports.authorizeMetadata;
      let late = 0;
      const spy = vi
        .spyOn(fixture.runtime.audiobookImports, "authorizeMetadata")
        .mockImplementation(async (trx) => {
          const grant = await authorize(trx);
          if (
            trx &&
            (
              await trx
                .selectFrom("audiobook_import_fulfillments")
                .select("status")
                .where("plan_id", "=", pending.planId)
                .executeTakeFirstOrThrow()
            ).status === "completed"
          ) {
            late++;
            await trx
              .updateTable("users")
              .set({ role: "user" })
              .where("id", "=", actor.id)
              .execute();
          }
          return grant;
        });
      try {
        const held = await recover(fixture, pending.editionId, pending.planId);
        expect(late).toBe(1);
        expect(held.statusCode, held.body).toBe(403);
        expect(await chapterRecoverySnapshot(fixture, pending)).toEqual(before);
        expect(
          await fixture.db
            .selectFrom("users")
            .selectAll()
            .where("id", "=", actor.id)
            .executeTakeFirstOrThrow()
        ).toEqual(actor);
      } finally {
        spy.mockRestore();
      }
      const recovered = await recover(fixture, pending.editionId, pending.planId);
      expect(recovered.statusCode, recovered.body).toBe(200);
      expect(recovered.json().purpose).toBe("generated-m4b");
    },
    generatedFfmpeg
  );
}, 30_000);

it.each(["purpose", "plan", "operations", "observe", "work", "author"] as const)(
  "refuses final intent-write trigger drift in %s",
  async (kind) => {
    await withRuntime(
      async () => probeResult,
      async (fixture) => {
        const pending = await preparePending(fixture, `Intent Write ${kind}`);
        await setObserve(fixture, false);
        await fixture.runtime.engine.stop();
        const before = await chapterRecoverySnapshot(fixture, pending);
        const poison =
          kind === "purpose"
            ? "UPDATE audiobook_import_fulfillments SET payload = json_set(payload, '$.purpose', 'unsupported') WHERE plan_id = NEW.plan_id;"
            : kind === "plan"
              ? "UPDATE import_plans SET status = 'failed' WHERE id = NEW.plan_id;"
              : kind === "operations"
                ? "UPDATE file_operations SET state = 'failed' WHERE plan_id = NEW.plan_id;"
                : kind === "work"
                  ? "UPDATE works SET title = 'Changed by intent trigger' WHERE identity_id = (SELECT work_identity_id FROM audiobook_editions WHERE identity_id = NEW.edition_identity_id);"
                  : kind === "author"
                    ? "UPDATE authors SET name = 'Changed by intent trigger' WHERE identity_id = (SELECT work.author_identity_id FROM works AS work INNER JOIN audiobook_editions AS edition ON edition.work_identity_id = work.identity_id WHERE edition.identity_id = NEW.edition_identity_id);"
                    : "UPDATE app_settings SET value = '1' WHERE key = 'runtime.denyAllSideEffects';";
        await sql
          .raw(
            `CREATE TRIGGER final_intent_poison AFTER UPDATE OF status ON audiobook_import_fulfillments WHEN NEW.status = 'completed' BEGIN ${poison} END`
          )
          .execute(fixture.db);
        const held = await recover(fixture, pending.editionId, pending.planId);
        expect(held.statusCode, held.body).toBe(kind === "observe" ? 403 : 409);
        expect(await chapterRecoverySnapshot(fixture, pending)).toEqual(before);
        expect(
          (
            await fixture.db
              .selectFrom("app_settings")
              .select("value")
              .where("key", "=", "runtime.denyAllSideEffects")
              .executeTakeFirstOrThrow()
          ).value
        ).toBe("0");
      }
    );
  },
  30_000
);

it.each(["plan", "operations"] as const)(
  "rolls back original attachment after final-grant %s drift",
  async (kind) => {
    await withRuntime(
      async () => probeResult,
      async (fixture) => {
        const pending = await preparePending(fixture, `Final Journal ${kind}`);
        await setObserve(fixture, false);
        await fixture.runtime.engine.stop();
        const before = await chapterRecoverySnapshot(fixture, pending);
        const authorize = fixture.runtime.audiobookImports.authorizeMetadata;
        let grants = 0;
        const spy = vi
          .spyOn(fixture.runtime.audiobookImports, "authorizeMetadata")
          .mockImplementation(async (trx) => {
            const grant = await authorize(trx);
            if (++grants === 4) {
              expect(trx?.isTransaction).toBe(true);
              if (kind === "plan")
                await trx!
                  .updateTable("import_plans")
                  .set({
                    plan: JSON.stringify({
                      ...JSON.parse(before.journal.plan),
                      captureTargetIdentity: false,
                    }),
                  })
                  .where("id", "=", pending.planId)
                  .execute();
              else
                await trx!
                  .updateTable("file_operations")
                  .set({ state: "failed" })
                  .where("plan_id", "=", pending.planId)
                  .execute();
            }
            return grant;
          });
        try {
          const held = await recover(fixture, pending.editionId, pending.planId);
          expect(grants).toBe(4);
          expect(held.statusCode, held.body).toBe(409);
          expect(await chapterRecoverySnapshot(fixture, pending)).toEqual(before);
        } finally {
          spy.mockRestore();
        }
      }
    );
  },
  30_000
);

it.each([false, true])(
  "refuses original target substitution at the final grant (same bytes: %s)",
  async (sameBytes) => {
    await withRuntime(
      async () => probeResult,
      async (fixture) => {
        const pending = await preparePending(fixture, `Final Object ${sameBytes}`);
        await setObserve(fixture, false);
        await fixture.runtime.engine.stop();
        const before = await chapterRecoverySnapshot(fixture, pending);
        const target = pending.targets[0]!;
        const backup = path.join(fixture.dir, "retained-reviewed-original.mp3");
        const originalBytes = readFileSync(target);
        const authorize = fixture.runtime.audiobookImports.authorizeMetadata;
        let grants = 0;
        const spy = vi
          .spyOn(fixture.runtime.audiobookImports, "authorizeMetadata")
          .mockImplementation(async (trx) => {
            const grant = await authorize(trx);
            if (++grants === 4) {
              expect(trx?.isTransaction).toBe(true);
              expect(path.relative(fixture.dir, target).startsWith("..")).toBe(false);
              expect(path.relative(fixture.dir, backup).startsWith("..")).toBe(false);
              renameSync(target, backup);
              writeFileSync(
                target,
                sameBytes ? originalBytes : Buffer.from("different replacement object")
              );
            }
            return grant;
          });
        try {
          const held = await recover(fixture, pending.editionId, pending.planId);
          expect(grants).toBe(4);
          expect(held.statusCode, held.body).toBe(409);
          const after = await chapterRecoverySnapshot(fixture, pending);
          expect(after.domain).toEqual(before.domain);
          expect(after.journal).toEqual(before.journal);
          expect(after.operations).toEqual(before.operations);
          expect(readFileSync(backup)).toEqual(originalBytes);
          expect(statSync(target, { bigint: true }).ino).not.toBe(
            statSync(backup, { bigint: true }).ino
          );
        } finally {
          spy.mockRestore();
        }
      }
    );
  },
  30_000
);

it.each(
  ([1, 4] as const).flatMap((grant) =>
    (["role", "disabled", "expired", "revoked", "other-actor"] as const).map((change) => ({
      grant,
      change,
    }))
  )
)(
  "refuses a current signed administrator session changed by $change at grant $grant",
  async ({ grant, change }) => {
    await withRuntime(
      async () => probeResult,
      async (fixture) => {
        const pending = await preparePending(fixture, `Session ${change} ${grant}`);
        await setObserve(fixture, false);
        const actor = await fixture.db
          .selectFrom("users")
          .selectAll()
          .where("username", "=", "admin")
          .executeTakeFirstOrThrow();
        const session = await fixture.db
          .selectFrom("sessions")
          .selectAll()
          .where("user_id", "=", actor.id)
          .executeTakeFirstOrThrow();
        const otherId = randomUUID();
        await fixture.db
          .insertInto("users")
          .values({ ...actor, id: otherId, username: `other-${otherId}` })
          .execute();
        const before = await chapterRecoverySnapshot(fixture, pending);
        const authorize = EffectBroker.prototype.authorize;
        let grants = 0;
        const spy = vi
          .spyOn(EffectBroker.prototype, "authorize")
          .mockImplementation(async function (
            this: EffectBroker,
            ...args: Parameters<EffectBroker["authorize"]>
          ) {
            const result = await authorize.apply(this, args);
            if (
              args[0] === "DB_MUTATE" &&
              args[1] === "audiobooks.import.fulfill" &&
              ++grants === grant
            ) {
              expect(result.granted).toBe(true);
              const db = (this as unknown as { guard: { modes: { db: Db } } }).guard.modes.db;
              expect(db.isTransaction).toBe(grant === 4);
              if (change === "role")
                await db
                  .updateTable("users")
                  .set({ role: "user" })
                  .where("id", "=", actor.id)
                  .execute();
              else if (change === "disabled")
                await db
                  .updateTable("users")
                  .set({ disabled_at: nowIso() })
                  .where("id", "=", actor.id)
                  .execute();
              else if (change === "expired")
                await db
                  .updateTable("sessions")
                  .set({ expires_at: "2000-01-01T00:00:00.000Z" })
                  .where("token_hash", "=", session.token_hash)
                  .execute();
              else if (change === "revoked")
                await db
                  .deleteFrom("sessions")
                  .where("token_hash", "=", session.token_hash)
                  .execute();
              else
                await db
                  .updateTable("sessions")
                  .set({ user_id: otherId })
                  .where("token_hash", "=", session.token_hash)
                  .execute();
            }
            return result;
          });
        try {
          const held = await recover(fixture, pending.editionId, pending.planId);
          expect(held.statusCode, held.body).toBe(403);
          expect(grants).toBe(grant);
          expect(await chapterRecoverySnapshot(fixture, pending)).toEqual(before);
          if (grant === 4) {
            expect(
              await fixture.db
                .selectFrom("users")
                .selectAll()
                .where("id", "=", actor.id)
                .executeTakeFirstOrThrow()
            ).toEqual(actor);
            expect(
              await fixture.db
                .selectFrom("sessions")
                .selectAll()
                .where("token_hash", "=", session.token_hash)
                .executeTakeFirstOrThrow()
            ).toEqual(session);
          }
        } finally {
          spy.mockRestore();
        }
        await fixture.db
          .updateTable("users")
          .set({ role: actor.role, disabled_at: actor.disabled_at })
          .where("id", "=", actor.id)
          .execute();
        await fixture.db
          .insertInto("sessions")
          .values(session)
          .onConflict((c) => c.column("token_hash").doUpdateSet(session))
          .execute();
        const recovered = await recover(fixture, pending.editionId, pending.planId);
        expect(recovered.statusCode, recovered.body).toBe(200);
        const after = await chapterRecoverySnapshot(fixture, pending);
        expect(after.objects).toEqual(before.objects);
        expect(after.journal).toEqual(before.journal);
        expect(after.operations).toEqual(before.operations);
        expect(after.domain.representations).toHaveLength(1);
        const replay = await recover(fixture, pending.editionId, pending.planId);
        expect(replay.statusCode, replay.body).toBe(200);
        expect(replay.json()).toEqual(recovered.json());
        expect(await chapterRecoverySnapshot(fixture, pending)).toEqual(after);
      }
    );
  },
  30_000
);

async function prepareLegacyPending(fixture: Fixture, title: string) {
  const create = ImportExecutor.prototype.createPlan;
  const capture = vi.spyOn(ImportExecutor.prototype, "createPlan").mockImplementation(function (
    this: ImportExecutor,
    plan,
    admit
  ) {
    return create.call(this, plan, async (trx) => {
      await admit?.(trx);
      const row = await trx
        .selectFrom("audiobook_import_fulfillments")
        .select(["payload", "edition_identity_id"])
        .where("plan_id", "=", plan.id)
        .executeTakeFirst();
      if (!row) return;
      // Simulate the old producer inside uncommitted admission, before any placement or receipt.
      const payload = JSON.parse(row.payload) as Record<string, unknown>;
      delete payload.bindingVersion;
      payload.binding = await audiobookImportBinding(trx, row.edition_identity_id);
      await trx
        .updateTable("audiobook_import_fulfillments")
        .set({ payload: JSON.stringify(payload) })
        .where("plan_id", "=", plan.id)
        .execute();
    });
  });
  try {
    return await preparePending(fixture, title);
  } finally {
    capture.mockRestore();
  }
}

it.each(["edition", "work", "author"] as const)(
  "retains exact legacy %s monitoring evidence until recovery, then permits pausing",
  async (scope) => {
    await withRuntime(
      async () => probeResult,
      async (fixture) => {
        const pending = await prepareLegacyPending(fixture, `Legacy Monitoring ${scope}`);
        await setObserve(fixture, false);
        const row = await fixture.db
          .selectFrom("audiobook_editions as edition")
          .innerJoin("works as work", "work.identity_id", "edition.work_identity_id")
          .select(["work.identity_id as workId", "work.author_identity_id as authorId"])
          .where("edition.identity_id", "=", pending.editionId)
          .executeTakeFirstOrThrow();
        const endpoint =
          scope === "edition"
            ? `/api/v1/audiobooks/${pending.editionId}/monitoring`
            : scope === "work"
              ? `/api/v1/books/works/${row.workId}/monitoring`
              : `/api/v1/books/authors/${row.authorId}/monitoring`;
        const request = (monitored = false) =>
          fixture.app.inject({
            method: "PUT",
            url: endpoint,
            headers: { cookie: fixture.cookie },
            payload: {
              expectedMonitored: true,
              monitored,
              ...(scope === "work"
                ? { expectedAuthorId: row.authorId, expectedAuthorMonitored: true }
                : {}),
            },
          });
        const before = await chapterRecoverySnapshot(fixture, pending);
        expect(Object.hasOwn(JSON.parse(before.domain.intents[0]!.payload), "bindingVersion")).toBe(
          false
        );
        expect((await request(true)).statusCode).toBe(200);
        expect(await chapterRecoverySnapshot(fixture, pending)).toEqual(before);
        const denied = await request();
        expect(denied.statusCode, denied.body).toBe(409);
        expect(denied.json().details).toEqual({ reason: "legacy-audiobook-import-pending" });
        expect(await chapterRecoverySnapshot(fixture, pending)).toEqual(before);
        const mover = vi.spyOn(ImportExecutor.prototype, "execute");
        try {
          const response = await recover(fixture, pending.editionId, pending.planId);
          expect(response.statusCode, response.body).toBe(200);
          expect(mover).not.toHaveBeenCalled();
          const after = await chapterRecoverySnapshot(fixture, pending);
          expect(after.objects).toEqual(before.objects);
          expect(after.operations).toEqual(before.operations);
          expect(after.domain.intents[0]!.payload).toBe(before.domain.intents[0]!.payload);
          expect((await request()).statusCode).toBe(200);
        } finally {
          mover.mockRestore();
        }
      }
    );
  }
);

it.each([null, 3])(
  "refuses unknown binding recipe %s without fallback or metadata effects",
  async (version) => {
    await withRuntime(
      async () => probeResult,
      async (fixture) => {
        const pending = await preparePending(fixture, `Unknown Binding ${version}`);
        await setObserve(fixture, false);
        const intent = await fixture.db
          .selectFrom("audiobook_import_fulfillments")
          .select("payload")
          .where("plan_id", "=", pending.planId)
          .executeTakeFirstOrThrow();
        const payload = JSON.parse(intent.payload) as Record<string, unknown>;
        payload.bindingVersion = version;
        await fixture.db
          .updateTable("audiobook_import_fulfillments")
          .set({ payload: JSON.stringify(payload) })
          .where("plan_id", "=", pending.planId)
          .execute();
        const before = await chapterRecoverySnapshot(fixture, pending);
        const response = await recover(fixture, pending.editionId, pending.planId);
        expect(response.statusCode, response.body).toBe(409);
        expect(await chapterRecoverySnapshot(fixture, pending)).toEqual(before);
      }
    );
  }
);

it("never upgrades an already drifted legacy receipt to the material binding", async () => {
  await withRuntime(
    async () => probeResult,
    async (fixture) => {
      const pending = await prepareLegacyPending(fixture, "Drifted Legacy Monitoring");
      await setObserve(fixture, false);
      await fixture.db
        .updateTable("audiobook_editions")
        .set({ updated_at: "2001-01-01T00:00:00.000Z" })
        .where("identity_id", "=", pending.editionId)
        .execute();
      const before = await chapterRecoverySnapshot(fixture, pending);
      const response = await recover(fixture, pending.editionId, pending.planId);
      expect(response.statusCode, response.body).toBe(409);
      expect(await chapterRecoverySnapshot(fixture, pending)).toEqual(before);
    }
  );
});

it.each(["title", "author", "sort-name", "duration", "manual-locks", "publisher", "kind"] as const)(
  "keeps the material binding strict for %s drift on an actual placed original",
  async (field) => {
    await withRuntime(
      async () => probeResult,
      async (fixture) => {
        const pending = await preparePending(fixture, `Material Binding ${field}`);
        await setObserve(fixture, false);
        const row = await fixture.db
          .selectFrom("audiobook_editions as edition")
          .innerJoin("works as work", "work.identity_id", "edition.work_identity_id")
          .select(["work.identity_id as workId", "work.author_identity_id as authorId"])
          .where("edition.identity_id", "=", pending.editionId)
          .executeTakeFirstOrThrow();
        if (field === "title")
          await fixture.db
            .updateTable("works")
            .set({ title: "Changed title" })
            .where("identity_id", "=", row.workId)
            .execute();
        else if (field === "author" || field === "sort-name")
          await fixture.db
            .updateTable("authors")
            .set(field === "author" ? { name: "Changed author" } : { sort_name: "Changed sort" })
            .where("identity_id", "=", row.authorId)
            .execute();
        else if (field === "kind")
          await fixture.db
            .updateTable("media_identities")
            .set({ kind: "movie" })
            .where("id", "=", row.workId)
            .execute();
        else
          await fixture.db
            .updateTable("audiobook_editions")
            .set(
              field === "duration"
                ? { total_duration_seconds: 61 }
                : field === "manual-locks"
                  ? { manual_locks: '["publisher"]' }
                  : { publisher: "Changed publisher" }
            )
            .where("identity_id", "=", pending.editionId)
            .execute();
        const before = await chapterRecoverySnapshot(fixture, pending);
        const response = await recover(fixture, pending.editionId, pending.planId);
        expect(response.statusCode, response.body).toBe(409);
        expect(await chapterRecoverySnapshot(fixture, pending)).toEqual(before);
      }
    );
  }
);

it.each(["edition", "work", "author", "edition-pause-resume"] as const)(
  "recovers actual pending placement after %s monitoring without changing retained evidence or repeating effects",
  async (scope) => {
    let probes = 0;
    await withRuntime(
      async () => {
        probes++;
        return probeResult;
      },
      async (fixture) => {
        const pending = await preparePending(fixture, `Monitoring Recovery ${scope}`);
        await setObserve(fixture, false);
        const row = await fixture.db
          .selectFrom("audiobook_editions as edition")
          .innerJoin("works as work", "work.identity_id", "edition.work_identity_id")
          .select(["work.identity_id as workId", "work.author_identity_id as authorId"])
          .where("edition.identity_id", "=", pending.editionId)
          .executeTakeFirstOrThrow();
        const before = await chapterRecoverySnapshot(fixture, pending);
        const endpoint = scope.startsWith("edition")
          ? `/api/v1/audiobooks/${pending.editionId}/monitoring`
          : scope === "work"
            ? `/api/v1/books/works/${row.workId}/monitoring`
            : `/api/v1/books/authors/${row.authorId}/monitoring`;
        const pause = await fixture.app.inject({
          method: "PUT",
          url: endpoint,
          headers: { cookie: fixture.cookie },
          payload: {
            expectedMonitored: true,
            monitored: false,
            ...(scope === "work"
              ? { expectedAuthorId: row.authorId, expectedAuthorMonitored: true }
              : {}),
          },
        });
        expect(pause.statusCode, pause.body).toBe(200);
        if (scope === "edition-pause-resume") {
          const resume = await fixture.app.inject({
            method: "PUT",
            url: endpoint,
            headers: { cookie: fixture.cookie },
            payload: { expectedMonitored: false, monitored: true },
          });
          expect(resume.statusCode, resume.body).toBe(200);
        }
        const probeCount = probes;
        const mover = vi.spyOn(ImportExecutor.prototype, "execute");
        try {
          const response = await recover(fixture, pending.editionId, pending.planId);
          expect(response.statusCode, response.body).toBe(200);
          expect(mover).not.toHaveBeenCalled();
          expect(probes).toBe(probeCount);
          const after = await chapterRecoverySnapshot(fixture, pending);
          expect(after.objects).toEqual(before.objects);
          expect(after.journal).toEqual(before.journal);
          expect(after.operations).toEqual(before.operations);
          expect(after.domain.intents[0]!.payload).toBe(before.domain.intents[0]!.payload);
          expect(after.domain.intents[0]!.status).toBe("completed");
          const selected =
            scope === "work"
              ? after.works.find((work) => work.identity_id === row.workId)
              : scope === "author"
                ? after.authors.find((author) => author.identity_id === row.authorId)
                : after.editions.find((edition) => edition.identity_id === pending.editionId);
          expect(selected!.monitored).toBe(scope === "edition-pause-resume" ? 1 : 0);
        } finally {
          mover.mockRestore();
        }
      }
    );
  }
);

async function fulfillmentRows(fixture: Fixture, editionId: string) {
  return {
    assets: await fixture.db.selectFrom("file_assets").selectAll().orderBy("path").execute(),
    physical: await fixture.db.selectFrom("physical_files").selectAll().orderBy("id").execute(),
    claims: await fixture.db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
    representations: await fixture.db
      .selectFrom("audiobook_representations")
      .selectAll()
      .where("edition_identity_id", "=", editionId)
      .execute(),
    parts: await fixture.db.selectFrom("audiobook_parts").selectAll().execute(),
    chapters: await fixture.db
      .selectFrom("audiobook_chapters")
      .selectAll()
      .where("edition_identity_id", "=", editionId)
      .execute(),
    intents: await fixture.db
      .selectFrom("audiobook_import_fulfillments")
      .selectAll()
      .where("edition_identity_id", "=", editionId)
      .execute(),
  };
}

async function putManualChapter(fixture: Fixture, editionId: string, endSeconds: number) {
  const response = await fixture.app.inject({
    method: "PUT",
    url: `/api/v1/audiobooks/${editionId}/chapters`,
    headers: { cookie: fixture.cookie },
    payload: {
      chapters: [{ idx: 0, title: "Retained manual chapter", startSeconds: 10, endSeconds }],
    },
  });
  expect(response.statusCode, response.body).toBe(200);
  return response;
}

async function chapterRecoverySnapshot(
  fixture: Fixture,
  pending: Awaited<ReturnType<typeof preparePending>>
) {
  return {
    domain: await fulfillmentRows(fixture, pending.editionId),
    editions: await fixture.db
      .selectFrom("audiobook_editions")
      .selectAll()
      .orderBy("identity_id")
      .execute(),
    works: await fixture.db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
    authors: await fixture.db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
    identities: await fixture.db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
    aliases: await fixture.db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
    narrators: await fixture.db
      .selectFrom("audiobook_narrators")
      .selectAll()
      .orderBy("edition_identity_id")
      .orderBy("position")
      .execute(),
    journal: await fixture.db
      .selectFrom("import_plans")
      .selectAll()
      .where("id", "=", pending.planId)
      .executeTakeFirstOrThrow(),
    operations: await fixture.db
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", pending.planId)
      .orderBy("step_index")
      .execute(),
    objects: pending.targets.map((target) => {
      const identity = statSync(target, { bigint: true });
      return {
        target,
        bytes: readFileSync(target),
        dev: identity.dev,
        ino: identity.ino,
        size: identity.size,
        mtimeNs: identity.mtimeNs,
        ctimeNs: identity.ctimeNs,
      };
    }),
  };
}

const probeWithEmbeddedChapter = JSON.stringify({
  format: { format_name: "mp3", duration: "60", bit_rate: "128000", tags: {} },
  streams: [{ codec_type: "audio", codec_name: "mp3", channels: 2, duration: "60", tags: {} }],
  chapters: [{ start_time: "0", end_time: "30", tags: { title: "Embedded chapter" } }],
});

it("holds invalid retained manual chapters, then corrects and recovers the same actual journal once", async () => {
  await withRuntime(
    async () => probeWithEmbeddedChapter,
    async (fixture) => {
      const pending = await preparePending(fixture, "Retained Invalid Chapter Work");
      await setObserve(fixture, false);
      await putManualChapter(fixture, pending.editionId, 90);
      const before = await chapterRecoverySnapshot(fixture, pending);
      expect(
        before.editions.find((row) => row.identity_id === pending.editionId)!.total_duration_seconds
      ).toBeNull();
      const originalPayload = before.domain.intents[0]!.payload;
      expect(JSON.parse(originalPayload).totalDurationSeconds).toBe(60);

      const held = await recover(fixture, pending.editionId, pending.planId);
      expect(held.statusCode, held.body).toBe(409);
      expect(held.json().details).toEqual({
        reason: "chapter-timeline-conflict",
        totalDurationSeconds: 60,
        chapterIndexes: [0],
      });
      expect(await chapterRecoverySnapshot(fixture, pending)).toEqual(before);
      const listed = await fixture.app.inject({
        url: `/api/v1/audiobooks/${pending.editionId}/import-fulfillments`,
        headers: { cookie: fixture.cookie },
      });
      expect(listed.statusCode, listed.body).toBe(200);
      expect(listed.json().fulfillments).toMatchObject([
        {
          planId: pending.planId,
          status: "pending",
          journalStatus: "completed",
          representationId: null,
        },
      ]);

      await putManualChapter(fixture, pending.editionId, 60);
      const corrected = await fulfillmentRows(fixture, pending.editionId);
      expect(corrected.intents[0]!.payload).toBe(originalPayload);
      expect(corrected.intents[0]!.status).toBe("pending");
      const first = await recover(fixture, pending.editionId, pending.planId);
      expect(first.statusCode, first.body).toBe(200);
      const completed = await chapterRecoverySnapshot(fixture, pending);
      expect(completed.domain.representations).toHaveLength(1);
      expect(completed.domain.representations[0]!.id).toBe(first.json().representationId);
      expect(completed.domain.parts).toHaveLength(1);
      expect(completed.domain.chapters).toMatchObject([
        { title: "Retained manual chapter", end_seconds: 60, source: "manual", locked: 1 },
      ]);
      expect(completed.domain.intents).toMatchObject([
        {
          plan_id: pending.planId,
          status: "completed",
          representation_id: first.json().representationId,
        },
      ]);
      expect(completed.domain.intents[0]!.payload).toBe(originalPayload);
      expect(completed.objects).toEqual(before.objects);
      expect(completed.journal).toEqual(before.journal);
      expect(completed.operations).toEqual(before.operations);
      expect(completed.works).toEqual(before.works);
      expect(completed.authors).toEqual(before.authors);
      expect(completed.identities).toEqual(before.identities);
      expect(completed.aliases).toEqual(before.aliases);
      expect(completed.narrators).toEqual(before.narrators);
      const replay = await recover(fixture, pending.editionId, pending.planId);
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json()).toEqual(first.json());
      expect(await chapterRecoverySnapshot(fixture, pending)).toEqual(completed);
      expect(await fixture.db.selectFrom("import_plans").select("id").execute()).toHaveLength(1);
    }
  );
}, 30_000);

it("holds a measured chapter conflict despite a longer expected Edition duration", async () => {
  await withRuntime(
    async () => probeWithEmbeddedChapter,
    async (fixture) => {
      const pending = await preparePending(fixture, "Expected Versus Measured Timeline Work", 120);
      await setObserve(fixture, false);
      await putManualChapter(fixture, pending.editionId, 90);
      const before = await chapterRecoverySnapshot(fixture, pending);
      expect(
        before.editions.find((row) => row.identity_id === pending.editionId)!.total_duration_seconds
      ).toBe(120);
      expect(JSON.parse(before.domain.intents[0]!.payload).totalDurationSeconds).toBe(60);
      const held = await recover(fixture, pending.editionId, pending.planId);
      expect(held.statusCode, held.body).toBe(409);
      expect(held.json().details).toEqual({
        reason: "chapter-timeline-conflict",
        totalDurationSeconds: 60,
        chapterIndexes: [0],
      });
      expect(await chapterRecoverySnapshot(fixture, pending)).toEqual(before);
    }
  );
}, 30_000);

it.each(["duration", "chapters"] as const)(
  "rolls back late %s drift after the last genuine fulfillment grant",
  async (drift) => {
    await withRuntime(
      async () => probeWithEmbeddedChapter,
      async (fixture) => {
        const pending = await preparePending(fixture, `Final Grant ${drift} Work`);
        await setObserve(fixture, false);
        await putManualChapter(fixture, pending.editionId, drift === "duration" ? 50 : 30);
        const before = await chapterRecoverySnapshot(fixture, pending);
        const authorize = EffectBroker.prototype.authorize;
        let grants = 0;
        const spy = vi
          .spyOn(EffectBroker.prototype, "authorize")
          .mockImplementation(async function (
            this: EffectBroker,
            ...args: Parameters<EffectBroker["authorize"]>
          ) {
            const result = await authorize.apply(this, args);
            if (args[0] === "DB_MUTATE" && args[1] === "audiobooks.import.fulfill") {
              expect(result.granted).toBe(true);
              if (++grants === 4) {
                // Recover's runtime closure retains the genuine broker; mutate only its own TX.
                const trx = (this as unknown as { guard: { modes: { db: Db } } }).guard.modes.db;
                expect(trx.isTransaction).toBe(true);
                if (drift === "duration")
                  await trx
                    .updateTable("audiobook_editions")
                    .set({ total_duration_seconds: 20 })
                    .where("identity_id", "=", pending.editionId)
                    .execute();
                else
                  await trx
                    .updateTable("audiobook_chapters")
                    .set({ end_seconds: 90 })
                    .where("edition_identity_id", "=", pending.editionId)
                    .execute();
              }
            }
            return result;
          });
        try {
          const held = await recover(fixture, pending.editionId, pending.planId);
          expect(grants).toBe(4);
          expect(held.statusCode, held.body).toBe(409);
          expect(held.json().details).toEqual({
            reason: "chapter-timeline-conflict",
            totalDurationSeconds: drift === "duration" ? 20 : 60,
            chapterIndexes: [0],
          });
          expect(await chapterRecoverySnapshot(fixture, pending)).toEqual(before);
        } finally {
          spy.mockRestore();
        }
        const retried = await recover(fixture, pending.editionId, pending.planId);
        expect(retried.statusCode, retried.body).toBe(200);
        expect((await fulfillmentRows(fixture, pending.editionId)).representations).toHaveLength(1);
      }
    );
  },
  30_000
);

it("retains valid manual chapters instead of rejected invalid embedded chapters from a real journal", async () => {
  const invalidEmbedded = JSON.parse(probeWithEmbeddedChapter);
  invalidEmbedded.chapters[0].end_time = "90";
  await withRuntime(
    async () => JSON.stringify(invalidEmbedded),
    async (fixture) => {
      const pending = await preparePending(fixture, "Valid Manual Invalid Embedded Work");
      await setObserve(fixture, false);
      await putManualChapter(fixture, pending.editionId, 50);
      const before = await chapterRecoverySnapshot(fixture, pending);
      expect(JSON.parse(before.domain.intents[0]!.payload).chapters[0].endSeconds).toBe(90);
      const response = await recover(fixture, pending.editionId, pending.planId);
      expect(response.statusCode, response.body).toBe(200);
      const completed = await chapterRecoverySnapshot(fixture, pending);
      expect(completed.domain.chapters).toEqual(before.domain.chapters);
      expect(completed.domain.representations).toHaveLength(1);
      expect(
        completed.editions.find((row) => row.identity_id === pending.editionId)!
          .total_duration_seconds
      ).toBe(60);
      expect(completed.journal).toEqual(before.journal);
      expect(completed.operations).toEqual(before.operations);
      expect(completed.objects).toEqual(before.objects);
    }
  );
}, 30_000);

it("keeps unknown measured duration unknown while recovering retained manual chapters", async () => {
  const unknownDuration = JSON.parse(probeResult);
  delete unknownDuration.format.duration;
  delete unknownDuration.streams[0].duration;
  await withRuntime(
    async () => JSON.stringify(unknownDuration),
    async (fixture) => {
      const pending = await preparePending(fixture, "Unknown Measured Duration Work");
      await setObserve(fixture, false);
      await putManualChapter(fixture, pending.editionId, 90);
      const before = await chapterRecoverySnapshot(fixture, pending);
      expect(JSON.parse(before.domain.intents[0]!.payload).totalDurationSeconds).toBeNull();
      const response = await recover(fixture, pending.editionId, pending.planId);
      expect(response.statusCode, response.body).toBe(200);
      const completed = await chapterRecoverySnapshot(fixture, pending);
      expect(completed.domain.chapters).toEqual(before.domain.chapters);
      expect(completed.domain.representations).toHaveLength(1);
      expect(
        completed.editions.find((row) => row.identity_id === pending.editionId)!
          .total_duration_seconds
      ).toBeNull();
      expect(completed.journal).toEqual(before.journal);
      expect(completed.operations).toEqual(before.operations);
      expect(completed.objects).toEqual(before.objects);
    }
  );
}, 30_000);

it("recovers one completed journal through HTTP after Observe, preserving bytes and manual chapters", async () => {
  await withRuntime(
    async () => probeWithEmbeddedChapter,
    async (fixture) => {
      const pending = await preparePending(fixture, "Recoverable Synthetic Work");
      const listed = await fixture.app.inject({
        method: "GET",
        url: `/api/v1/audiobooks/${pending.editionId}/import-fulfillments`,
        headers: { cookie: fixture.cookie },
      });
      expect(listed.statusCode, listed.body).toBe(200);
      expect(listed.json().fulfillments).toMatchObject([
        {
          planId: pending.planId,
          status: "pending",
          journalStatus: "completed",
          representationId: null,
          partCount: 1,
        },
      ]);
      const before = await fulfillmentRows(fixture, pending.editionId);
      const denied = await recover(fixture, pending.editionId, pending.planId);
      expect(denied.statusCode, denied.body).toBe(503);
      expect(denied.json().code).toBe("EFFECT_DENIED");
      expect(await fulfillmentRows(fixture, pending.editionId)).toEqual(before);

      const placed = pending.targets.map((target) => ({
        target,
        bytes: readFileSync(target),
        identity: statSync(target, { bigint: true }),
      }));
      await setObserve(fixture, false);
      const manual = await fixture.app.inject({
        method: "PUT",
        url: `/api/v1/audiobooks/${pending.editionId}/chapters`,
        headers: { cookie: fixture.cookie },
        payload: {
          chapters: [{ idx: 0, title: "Manual chapter", startSeconds: 0, endSeconds: 25 }],
        },
      });
      expect(manual.statusCode, manual.body).toBe(200);
      const first = await recover(fixture, pending.editionId, pending.planId);
      expect(first.statusCode, first.body).toBe(200);
      const repId = first.json().representationId as string;
      expect(repId).toBeTruthy();
      const fulfilled = await fulfillmentRows(fixture, pending.editionId);
      expect(fulfilled.assets).toHaveLength(pending.targets.length);
      expect(fulfilled.claims).toHaveLength(pending.targets.length);
      expect(fulfilled.representations).toHaveLength(1);
      expect(fulfilled.representations[0]!.id).toBe(repId);
      expect(fulfilled.parts).toHaveLength(1);
      expect(fulfilled.parts[0]!.file_asset_id).toBeTruthy();
      expect(fulfilled.chapters).toMatchObject([
        { title: "Manual chapter", source: "manual", locked: 1 },
      ]);
      expect(fulfilled.intents).toMatchObject([
        { plan_id: pending.planId, status: "completed", representation_id: repId },
      ]);
      for (const original of placed) {
        expect(readFileSync(original.target)).toEqual(original.bytes);
        const current = statSync(original.target, { bigint: true });
        expect({ dev: current.dev, ino: current.ino, size: current.size }).toEqual({
          dev: original.identity.dev,
          ino: original.identity.ino,
          size: original.identity.size,
        });
      }
      expect(
        await fixture.db
          .selectFrom("file_operations")
          .selectAll()
          .where("plan_id", "=", pending.planId)
          .orderBy("step_index")
          .execute()
      ).toEqual(pending.operations);

      const again = await recover(fixture, pending.editionId, pending.planId);
      expect(again.statusCode, again.body).toBe(200);
      expect(again.json().representationId).toBe(repId);
      expect(await fulfillmentRows(fixture, pending.editionId)).toEqual(fulfilled);
    }
  );
}, 30_000);

for (const damage of ["removed", "same-bytes replacement"] as const) {
  it(`refuses recovery when a completed journal target is ${damage}`, async () => {
    await withRuntime(
      async () => probeResult,
      async (fixture) => {
        const pending = await preparePending(fixture, `Damaged Target ${damage}`);
        const target = pending.targets[0]!;
        if (damage === "removed") unlinkSync(target);
        else {
          const bytes = readFileSync(target);
          renameSync(target, `${target}.held`);
          writeFileSync(target, bytes);
        }
        await setObserve(fixture, false);
        const response = await recover(fixture, pending.editionId, pending.planId);
        expect(response.statusCode, response.body).toBe(409);
        const rows = await fulfillmentRows(fixture, pending.editionId);
        expect(rows.assets).toEqual([]);
        expect(rows.claims).toEqual([]);
        expect(rows.representations).toEqual([]);
        expect(rows.intents).toMatchObject([{ status: "pending", representation_id: null }]);
      }
    );
  }, 30_000);
}

it("refuses recovery after the parent Work title changes", async () => {
  await withRuntime(
    async () => probeResult,
    async (fixture) => {
      const pending = await preparePending(fixture, "Original Parent Title");
      const edition = await fixture.db
        .selectFrom("audiobook_editions")
        .select("work_identity_id")
        .where("identity_id", "=", pending.editionId)
        .executeTakeFirstOrThrow();
      await fixture.db
        .updateTable("works")
        .set({ title: "Changed Parent Title" })
        .where("identity_id", "=", edition.work_identity_id)
        .execute();
      await setObserve(fixture, false);
      const response = await recover(fixture, pending.editionId, pending.planId);
      expect(response.statusCode, response.body).toBe(409);
      const rows = await fulfillmentRows(fixture, pending.editionId);
      expect(rows.assets).toEqual([]);
      expect(rows.representations).toEqual([]);
      expect(rows.intents).toMatchObject([{ status: "pending", representation_id: null }]);
    }
  );
}, 30_000);

it("refuses recovery without a final placement receipt", async () => {
  await withRuntime(
    async () => probeResult,
    async (fixture) => {
      const pending = await preparePending(fixture, "Missing Receipt Work");
      const placement = await fixture.db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", pending.planId)
        .where("kind", "in", ["hardlink", "reflink", "place"])
        .orderBy("step_index")
        .executeTakeFirstOrThrow();
      const expected = JSON.parse(placement.expected) as Record<string, unknown>;
      delete expected.targetReceipt;
      await fixture.db
        .updateTable("file_operations")
        .set({ expected: JSON.stringify(expected) })
        .where("id", "=", placement.id)
        .execute();
      await setObserve(fixture, false);
      const response = await recover(fixture, pending.editionId, pending.planId);
      expect(response.statusCode, response.body).toBe(409);
      const rows = await fulfillmentRows(fixture, pending.editionId);
      expect(rows.assets).toEqual([]);
      expect(rows.representations).toEqual([]);
      expect(rows.intents).toMatchObject([{ status: "pending", representation_id: null }]);
    }
  );
}, 30_000);

it("rolls back inventory, ownership and representation on a part insert failure", async () => {
  await withRuntime(
    async () => probeResult,
    async (fixture) => {
      const pending = await preparePending(fixture, "Atomic Fulfillment Work");
      await setObserve(fixture, false);
      await sql
        .raw(
          `
      CREATE TRIGGER audiobook_part_insert_failure
      BEFORE INSERT ON audiobook_parts
      BEGIN SELECT RAISE(ABORT, 'synthetic part insert failure'); END
    `
        )
        .execute(fixture.db);
      const failed = await recover(fixture, pending.editionId, pending.planId);
      expect(failed.statusCode, failed.body).toBe(500);
      const afterFailure = await fulfillmentRows(fixture, pending.editionId);
      expect(afterFailure.assets).toEqual([]);
      expect(afterFailure.physical).toEqual([]);
      expect(afterFailure.claims).toEqual([]);
      expect(afterFailure.representations).toEqual([]);
      expect(afterFailure.parts).toEqual([]);
      expect(afterFailure.intents).toMatchObject([
        { plan_id: pending.planId, status: "pending", representation_id: null },
      ]);
      for (const target of pending.targets) expect(existsSync(target)).toBe(true);
      await sql.raw("DROP TRIGGER audiobook_part_insert_failure").execute(fixture.db);
      const retried = await recover(fixture, pending.editionId, pending.planId);
      expect(retried.statusCode, retried.body).toBe(200);
      expect((await fulfillmentRows(fixture, pending.editionId)).representations).toHaveLength(1);
    }
  );
}, 30_000);
