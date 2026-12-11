import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance, InjectOptions } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { ClientJob, DownloadClientAdapter } from "@mediarr/download-clients";
import { buildApp } from "./app.js";
import { observeDownloadClients } from "./services/downloadObservation.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * P0E — download-client observation is read-only truth: client health comes from a real
 * connection test, the observed queue lists every job the client reports (Mediarr-owned, donor-owned
 * or unknown), vanished jobs are marked gone (never deleted), and the whole pass runs under the
 * default Observe/DENY_ALL profile because it mutates nothing on any client.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

const queue: ClientJob[] = [];
let connectionOk = true;
let getJobsCalls = 0;

const fakeAdapter: DownloadClientAdapter = {
  kind: "fake-observed",
  capabilities: { protocol: "torrent" } as DownloadClientAdapter["capabilities"],
  async testConnection() {
    return connectionOk
      ? { ok: true, version: "fake 1.0" }
      : { ok: false, message: "auth failed for user admin with password hunter2" };
  },
  async add() {
    throw new Error("observation never adds");
  },
  async getJobs() {
    getJobsCalls++;
    return queue.map((j) => ({ ...j }));
  },
};

const job = (over: Partial<ClientJob> & { externalId: string; name: string }): ClientJob => ({
  state: "downloading",
  progress: 0.5,
  sizeBytes: 1000,
  uploadedBytes: 0,
  ratio: 0,
  seedingTimeSeconds: null,
  etaSeconds: null,
  category: null,
  savePath: "/downloads",
  contentPath: null,
  seeding: false,
  errorMessage: null,
  ...over,
});

let clientId: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-dlobs-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp, appConfig: config });
  runtime.clientRegistry.register(fakeAdapter);
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  await runtime.start();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;

  clientId = randomUUID();
  const now = nowIso();
  await dbCtx.handle.db
    .insertInto("download_clients")
    .values({
      id: clientId,
      name: "Fake",
      kind: "fake-observed",
      enabled: 1,
      priority: 1,
      host: "fake",
      port: 1,
      use_ssl: 0,
      url_base: null,
      username: "admin",
      password: "hunter2",
      api_key: null,
      category: "radarr",
      settings: "{}",
      created_at: now,
      updated_at: now,
    })
    .execute();
  await dbCtx.handle.db
    .insertInto("download_clients")
    .values({
      id: randomUUID(),
      name: "Disabled",
      kind: "fake-observed",
      enabled: 0,
      priority: 2,
      host: "fake",
      port: 1,
      use_ssl: 0,
      url_base: null,
      username: null,
      password: null,
      api_key: null,
      category: null,
      settings: "{}",
      created_at: now,
      updated_at: now,
    })
    .execute();
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const api = (method: "GET" | "POST", url: string, payload?: unknown) => {
  const options: InjectOptions = { method, url: `/api/v1${url}`, headers: { cookie } };
  if (payload !== undefined) options.payload = payload as Record<string, unknown>;
  return app.inject(options);
};

const safeMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

describe("download-client observation", () => {
  it("records health and the full observed queue with ownership, and marks vanished jobs gone", async () => {
    queue.push(
      job({ externalId: "AAA111", name: "Some.Movie.2024.1080p", category: "radarr" }),
      job({
        externalId: "BBB222",
        name: "Show.S01E01",
        category: "tv-sonarr",
        state: "completed",
        progress: 1,
        seeding: true,
      }),
      job({ externalId: "CCC333", name: "unlabelled.iso", category: null }),
      job({ externalId: "DDD444", name: "Mediarr.Grab", category: "mediarr" })
    );
    // a Mediarr grab that owns DDD444
    await dbCtx.handle.db
      .insertInto("grabs")
      .values({
        id: "grab-1",
        resource_ref: "movie:x",
        release_title: "Mediarr.Grab",
        indexer_id: null,
        download_client_id: clientId,
        external_client_job_id: "ddd444",
        status: "downloading",
        correlation_id: "corr-1",
        grabbed_at: nowIso(),
      } as never)
      .execute();

    const first = await observeDownloadClients(
      dbCtx.handle.db,
      runtime.clientRegistry,
      runtime.secretBox,
      { safeMessage }
    );
    expect(first).toHaveLength(1); // the disabled client is not observed
    expect(first[0]).toMatchObject({
      state: "healthy",
      version: "fake 1.0",
      jobs: 4,
      newJobs: 4,
      goneJobs: 0,
      ownership: { mediarr: 1, donor: 2, unknown: 1 },
    });

    const clients = (await api("GET", "/download-clients")).json() as {
      clients: {
        name: string;
        health: { state: string; version: string | null; lastOkAt: string | null };
      }[];
    };
    expect(clients.clients.find((c) => c.name === "Fake")?.health).toMatchObject({
      state: "healthy",
      version: "fake 1.0",
    });
    expect(clients.clients.find((c) => c.name === "Disabled")?.health).toMatchObject({
      state: "untested",
      lastOkAt: null,
    });

    const observed = (await api("GET", "/download-clients/observed")).json() as {
      jobs: {
        externalId: string;
        ownership: string;
        grabId: string | null;
        state: string;
        goneAt: string | null;
      }[];
      total: number;
      counts: { byOwnership: Record<string, number>; byState: Record<string, number> };
    };
    expect(observed.total).toBe(4);
    expect(observed.counts.byOwnership).toEqual({ mediarr: 1, donor: 2, unknown: 1 });
    expect(observed.counts.byState).toEqual({ downloading: 3, completed: 1 });
    expect(observed.jobs.find((j) => j.externalId === "DDD444")).toMatchObject({
      ownership: "mediarr",
      grabId: "grab-1",
    });
    const donorOnly = (await api("GET", "/download-clients/observed?ownership=donor")).json() as {
      jobs: { externalId: string }[];
    };
    expect(donorOnly.jobs.map((j) => j.externalId).sort()).toEqual(["AAA111", "BBB222"]);

    // second pass: one job vanished, one progressed → updated in place, vanished one marked gone
    queue.splice(2, 1);
    queue[0]!.progress = 0.9;
    const second = await observeDownloadClients(
      dbCtx.handle.db,
      runtime.clientRegistry,
      runtime.secretBox,
      { safeMessage }
    );
    expect(second[0]).toMatchObject({ jobs: 3, newJobs: 0, goneJobs: 1 });
    const after = (await api("GET", "/download-clients/observed?includeGone=true")).json() as {
      jobs: { externalId: string; goneAt: string | null; progress: number }[];
    };
    expect(after.jobs).toHaveLength(4);
    expect(after.jobs.find((j) => j.externalId === "CCC333")!.goneAt).not.toBeNull();
    expect(after.jobs.find((j) => j.externalId === "AAA111")!.progress).toBe(0.9);
    expect((await api("GET", "/download-clients/observed")).json().total).toBe(3);
  });

  it("a failed connection is recorded as failed health with a redacted message, queue untouched", async () => {
    connectionOk = false;
    const res = await observeDownloadClients(
      dbCtx.handle.db,
      runtime.clientRegistry,
      runtime.secretBox,
      {
        safeMessage: (error, config) =>
          safeMessage(error)
            .split(config.password ?? " ")
            .join("•••"),
      }
    );
    expect(res[0]).toMatchObject({ state: "failed", jobs: 0 });
    const clients = (await api("GET", "/download-clients")).json() as {
      clients: {
        name: string;
        health: { state: string; lastError: string | null; lastOkAt: string | null };
      }[];
    };
    const fake = clients.clients.find((c) => c.name === "Fake")!.health;
    expect(fake.state).toBe("failed");
    expect(fake.lastOkAt).not.toBeNull(); // the earlier success is kept as evidence
    expect((await api("GET", "/download-clients/observed")).json().total).toBe(3);
    connectionOk = true;
  });

  it("the observe route enqueues the durable job under Observe and the job runs it", async () => {
    const before = getJobsCalls;
    const res = await api("POST", "/download-clients/observe");
    expect(res.statusCode).toBe(200);
    const { jobId } = res.json() as { jobId: string };
    const deadline = Date.now() + 10_000;
    for (;;) {
      const row = await dbCtx.handle.db
        .selectFrom("jobs")
        .select(["status", "error", "result"])
        .where("id", "=", jobId)
        .executeTakeFirstOrThrow();
      if (row.status === "succeeded" || row.status === "failed") {
        expect(row.status, row.error ?? "").toBe("succeeded");
        expect(JSON.parse(row.result as string)).toMatchObject({
          clients: 1,
          healthy: 1,
          failed: 0,
          jobs: 3,
        });
        break;
      }
      if (Date.now() > deadline) throw new Error("observe job did not finish");
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(getJobsCalls).toBeGreaterThan(before);
  });

  it("reopens a retained gone observation without recreating or deleting its historical identity", async () => {
    const previous = queue.splice(0);
    const externalId = `history-${randomUUID()}`;
    const observe = () => observeDownloadClients(dbCtx.handle.db, runtime.clientRegistry, runtime.secretBox, { safeMessage });
    try {
      queue.push(job({ externalId, name: "Synthetic returned observation" }));
      await observe();
      const id = `${clientId}:${externalId}`;
      const original = await dbCtx.handle.db.selectFrom("download_client_observed_jobs").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
      queue.length = 0;
      await observe();
      expect((await dbCtx.handle.db.selectFrom("download_client_observed_jobs").select("gone_at").where("id", "=", id).executeTakeFirstOrThrow()).gone_at).not.toBeNull();
      queue.push(job({ externalId, name: original.name }));
      const result = await observe();
      expect(result[0]?.newJobs).toBe(0);
      expect(await dbCtx.handle.db.selectFrom("download_client_observed_jobs").select(["id", "first_seen_at", "gone_at"])
        .where("id", "=", id).executeTakeFirstOrThrow()).toEqual({ id, first_seen_at: original.first_seen_at, gone_at: null });
    } finally { queue.splice(0, queue.length, ...previous); }
  });

  it("keeps a claim that committed immediately before the queue refresh transaction", async () => {
    const db = dbCtx.handle.db;
    const externalId = randomUUID();
    const release = job({ externalId, name: "Adopted while refreshing", category: "sonarr" });
    const observationId = `${clientId}:${externalId}`;
    const grabId = randomUUID();
    queue.push(release);
    const opts = { safeMessage };
    try {
      await observeDownloadClients(db, runtime.clientRegistry, runtime.secretBox, opts);
      release.progress = 0.9;
      const observationDb = db.withPlugin({ transformQuery: ({ node }) => node, transformResult: async ({ result }) => result });
      const transaction = observationDb.transaction();
      const execute = transaction.execute.bind(transaction);
      vi.spyOn(transaction, "execute").mockImplementationOnce(async (callback) => {
        await db.transaction().execute(async (trx) => {
          await trx.insertInto("grabs").values({
            id: grabId, resource_ref: "movie:x", release_title: release.name,
            indexer_id: null, download_client_id: clientId, external_client_job_id: externalId,
            status: "sent", correlation_id: grabId, grabbed_at: nowIso(),
          } as never).execute();
          await trx.updateTable("download_client_observed_jobs").set({ ownership: "mediarr", grab_id: grabId })
            .where("id", "=", observationId).execute();
        });
        return execute(callback);
      });
      vi.spyOn(observationDb, "transaction").mockReturnValueOnce(transaction);

      await observeDownloadClients(observationDb, runtime.clientRegistry, runtime.secretBox, opts);
      const actual = await db.selectFrom("download_client_observed_jobs").select(["ownership", "grab_id", "progress"])
        .where("id", "=", observationId).executeTakeFirstOrThrow();
      expect(actual).toEqual({ ownership: "mediarr", grab_id: grabId, progress: 0.9 });
    } finally { queue.splice(queue.indexOf(release), 1); }
  });
});
