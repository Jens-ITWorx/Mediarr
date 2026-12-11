import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { expect, it, vi } from "vitest";
import type { AudioProbeRunner } from "@mediarr/audiobooks";
import { loadConfig } from "@mediarr/config";
import { nowIso, type JobsTable } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

const probeResult = JSON.stringify({
  format: { format_name: "mp3", duration: "60", bit_rate: "128000", tags: {} },
  streams: [{ codec_type: "audio", codec_name: "mp3", channels: 2, duration: "60", tags: {} }],
  chapters: [],
});

type SafeJob = Pick<JobsTable, "status" | "attempt" | "run_at" | "error" | "waiting_reason">;

async function pollJob(
  readJob: () => Promise<SafeJob | undefined>,
  signal: AbortSignal,
  ready: (job: SafeJob | undefined) => boolean,
  observe: (job: SafeJob | undefined) => void
): Promise<void> {
  while (!signal.aborted) {
    const job = await readJob();
    observe(job);
    if (signal.aborted || ready(job)) return;
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, 20);
      signal.addEventListener("abort", finish, { once: true });
      if (signal.aborted) finish();
    });
  }
}

function terminal(job: SafeJob | undefined): boolean {
  return job?.status === "succeeded" || job?.status === "failed" || job?.status === "cancelled";
}

async function boundedJob(
  readJob: () => Promise<SafeJob | undefined>,
  label: string,
  probeState: () => { initialProbeEntered: boolean; normalProbeEntered: boolean },
  ready: (job: SafeJob | undefined) => boolean = terminal
): Promise<void> {
  const controller = new AbortController();
  let lastJob: SafeJob | null = null;
  const polling = pollJob(readJob, controller.signal, ready, (job) => {
    lastJob = job
      ? {
          status: job.status,
          attempt: job.attempt,
          run_at: job.run_at,
          error: job.error,
          waiting_reason: job.waiting_reason,
        }
      : null;
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      polling,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () =>
            reject(
              new Error(
                `timed out waiting for ${label}; ${JSON.stringify({ lastJob, ...probeState() })}`
              )
            ),
          10_000
        );
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
    controller.abort();
    // A timed-out DB read must settle before the fixture closes its database.
    await polling.catch(() => undefined);
  }
}

it("cancels and drains a timed-out job poll before returning safe diagnostics", async () => {
  vi.useFakeTimers();
  let releaseRead!: () => void;
  const heldRead = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  let calls = 0;
  let settled = false;
  let waiting: Promise<void> | undefined;
  const job = {
    status: "queued" as const,
    attempt: 1,
    run_at: "2026-10-16T00:00:00.000Z",
    error: "last safe error",
    waiting_reason: "global_limit",
    payload: "must not appear in diagnostics",
  };
  try {
    waiting = boundedJob(
      async () => {
        calls += 1;
        if (calls > 1) await heldRead;
        return job;
      },
      "fixture job",
      () => ({ initialProbeEntered: true, normalProbeEntered: false })
    );
    void waiting.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );
    const rejection = expect(waiting).rejects.toThrow(
      `timed out waiting for fixture job; ${JSON.stringify({
        lastJob: {
          status: job.status,
          attempt: job.attempt,
          run_at: job.run_at,
          error: job.error,
          waiting_reason: job.waiting_reason,
        },
        initialProbeEntered: true,
        normalProbeEntered: false,
      })}`
    );
    await vi.advanceTimersByTimeAsync(20);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(9_980);
    expect(settled).toBe(false);
    releaseRead();
    await rejection;
    expect(settled).toBe(true);
    await vi.advanceTimersByTimeAsync(40);
    expect(calls).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    releaseRead();
    await vi.runOnlyPendingTimersAsync();
    await waiting?.catch(() => undefined);
    vi.useRealTimers();
  }
});

it("preserves staged sidecars across a mid-flight Observe denial and a normal import", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-audiobook-import-mode-race-"));
  const stagingDir = path.join(dir, "staging");
  mkdirSync(stagingDir);
  const audioPath = path.join(stagingDir, "synthetic.mp3");
  const metadataPath = path.join(stagingDir, "metadata.opf");
  const descriptionPath = path.join(stagingDir, "desc.txt");
  const normalStaging = path.join(dir, "normal-staging");
  const normalAudio = path.join(normalStaging, "normal.mp3");
  const audioBytes = Buffer.from("synthetic staged audio fixture");
  const operatorMetadata = Buffer.from("operator-owned metadata sentinel");
  writeFileSync(audioPath, audioBytes);
  writeFileSync(metadataPath, operatorMetadata);

  let initialProbeEntered = false;
  let normalProbeEntered = false;
  const probeState = () => ({ initialProbeEntered, normalProbeEntered });
  let resumeProbe!: () => void;
  const held = new Promise<void>((resolve) => {
    resumeProbe = resolve;
  });
  const probeRunner: AudioProbeRunner = async (filePath) => {
    if (path.resolve(filePath) === path.resolve(audioPath)) initialProbeEntered = true;
    if (path.resolve(filePath) === path.resolve(normalAudio)) normalProbeEntered = true;
    await held;
    return probeResult;
  };

  const ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const runtime = createRuntime(db, {
    pollMs: 20,
    dataDir: dir,
    audiobookProbeRunner: probeRunner,
  });
  let app: FastifyInstance | undefined;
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
    expect(setup.statusCode).toBe(200);
    const cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
    const normal = await app.inject({
      method: "PUT",
      url: "/api/v1/operations/observe",
      headers: { cookie },
      payload: { enabled: false },
    });
    expect(normal.statusCode, normal.body).toBe(200);
    const add = await app.inject({
      method: "POST",
      url: "/api/v1/audiobooks",
      headers: { cookie },
      payload: {
        author: "Synthetic Import Author",
        title: "Synthetic Import Work",
        narrators: ["Synthetic Narrator"],
        language: "en",
      },
    });
    expect(add.statusCode, add.body).toBe(201);
    const editionId = add.json().editionId as string;

    const before = {
      assets: await db.selectFrom("file_assets").select("id").execute(),
      physicalFiles: await db.selectFrom("physical_files").select("id").execute(),
      claims: await db.selectFrom("ownership_claims").select("id").execute(),
      representations: await db
        .selectFrom("audiobook_representations")
        .select("id")
        .where("edition_identity_id", "=", editionId)
        .execute(),
    };

    const queued = await app.inject({
      method: "POST",
      url: `/api/v1/audiobooks/${editionId}/import`,
      headers: { cookie },
      payload: {
        sourceFiles: [audioPath],
        description: "Synthetic description requiring a new desc.txt sidecar",
      },
    });
    expect(queued.statusCode, queued.body).toBe(202);
    const jobId = queued.json().jobId as string;

    // The probe callback is inside the real worker handler, past its entry EffectBroker check.
    await boundedJob(
      () => runtime.engine.get(jobId),
      "audiobook probe to enter the import handler",
      probeState,
      () => initialProbeEntered
    );
    expect((await runtime.engine.get(jobId))?.status).toBe("running");
    await db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
      .onConflict((conflict) =>
        conflict.column("key").doUpdateSet({ value: "1", updated_at: nowIso() })
      )
      .execute();
    resumeProbe();

    await boundedJob(() => runtime.engine.get(jobId), "audiobook import job to finish", probeState);

    expect({
      metadata: readFileSync(metadataPath, "utf8"),
      descriptionCreated: existsSync(descriptionPath),
      audio: readFileSync(audioPath, "utf8"),
      assets: await db.selectFrom("file_assets").select("id").execute(),
      physicalFiles: await db.selectFrom("physical_files").select("id").execute(),
      claims: await db.selectFrom("ownership_claims").select("id").execute(),
      representations: await db
        .selectFrom("audiobook_representations")
        .select("id")
        .where("edition_identity_id", "=", editionId)
        .execute(),
    }).toEqual({
      metadata: operatorMetadata.toString("utf8"),
      descriptionCreated: false,
      audio: audioBytes.toString("utf8"),
      ...before,
    });

    // A successful import must also leave an operator-owned source sidecar alone while placing
    // Mediarr's newly generated metadata through the journal in the library.
    await db
      .updateTable("app_settings")
      .set({ value: "0", updated_at: nowIso() })
      .where("key", "=", "runtime.denyAllSideEffects")
      .execute();
    mkdirSync(normalStaging);
    const normalMetadata = path.join(normalStaging, "metadata.opf");
    const normalSentinel = "operator metadata for the normal import";
    writeFileSync(normalAudio, Buffer.from("second synthetic staged audio fixture"));
    writeFileSync(normalMetadata, normalSentinel);
    const normalAdd = await app.inject({
      method: "POST",
      url: "/api/v1/audiobooks",
      headers: { cookie },
      payload: {
        author: "Synthetic Import Author",
        title: "A Separate Normal Import Work",
        narrators: ["Synthetic Narrator"],
        language: "en",
      },
    });
    expect(normalAdd.statusCode, normalAdd.body).toBe(201);
    const normalEditionId = normalAdd.json().editionId as string;
    const normalQueued = await app.inject({
      method: "POST",
      url: `/api/v1/audiobooks/${normalEditionId}/import`,
      headers: { cookie },
      payload: { sourceFiles: [normalAudio] },
    });
    expect(normalQueued.statusCode, normalQueued.body).toBe(202);
    const normalJobId = normalQueued.json().jobId as string;
    await boundedJob(
      () => runtime.engine.get(normalJobId),
      "normal audiobook import job to finish",
      probeState
    );
    expect(normalProbeEntered).toBe(true);
    expect((await runtime.engine.get(normalJobId))?.status).toBe("succeeded");
    expect(readFileSync(normalMetadata, "utf8")).toBe(normalSentinel);
    const importedMetadata = await db
      .selectFrom("file_assets")
      .select("path")
      .where("path", "like", "%metadata.opf")
      .execute();
    expect(importedMetadata).toHaveLength(1);
    if (process.platform !== "win32") {
      expect(statSync(importedMetadata[0]!.path).mode & 0o777).toBe(0o666 & ~process.umask());
    }
    expect(readFileSync(importedMetadata[0]!.path, "utf8")).toContain(
      "A Separate Normal Import Work"
    );
  } finally {
    resumeProbe();
    await runtime.stop();
    if (app) await app.close();
    await ctx.cleanup();
    const resolvedDir = path.resolve(dir);
    const resolvedTemp = path.resolve(tmpdir());
    if (
      !path.isAbsolute(dir) ||
      path.dirname(resolvedDir) !== resolvedTemp ||
      !path.basename(resolvedDir).startsWith("mediarr-audiobook-import-mode-race-") ||
      !lstatSync(resolvedDir).isDirectory() ||
      lstatSync(resolvedDir).isSymbolicLink() ||
      path.resolve(realpathSync(resolvedDir)) !==
        path.join(path.resolve(realpathSync(resolvedTemp)), path.basename(resolvedDir))
    ) {
      throw new Error("refusing to remove an unverified audiobook import mode race fixture");
    }
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
