import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { registerPrivacyCorrelation } from "@mediarr/jobs";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { setAdultEnabled } from "./services/adultScope.js";
import { withoutAdultReleases } from "./services/adultReleases.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** Adult domain slice 2 part A: shared jobs/events/activity/decision/search lists never leak. */
let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string, baseUrl: string;
let adminCookie: string, adminId: string, viewerCookie: string;
const PASSWORD = "correct-horse-battery";
const CANARY = "CANARY-ADULT-7f3a";

const sceneRef = `adult-scene:${randomUUID()}`;
const privateCorrelation = randomUUID();
const ids = {
  adultEvent: "",
  privateEvent: "",
  publicEvent: "",
  adultTypeJob: "",
  adultRefJob: "",
  publicJob: "",
  adultGrab: randomUUID(),
  privateGrab: randomUUID(),
  decision: randomUUID(),
  attempt: randomUUID(),
  privateAttempt: randomUUID(),
};
const hiddenIds = () => [
  ids.adultEvent,
  ids.privateEvent,
  ids.adultTypeJob,
  ids.adultRefJob,
  ids.adultGrab,
  ids.privateGrab,
  ids.decision,
  ids.attempt,
  ids.privateAttempt,
];

const call = (cookie: string, method: "GET" | "PUT" | "POST", url: string, payload?: unknown) =>
  app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(payload ? { payload: payload as never } : {}),
  });
const login = async (username: string, password: string) => {
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username, password },
  });
  return `mediarr_session=${res.cookies.find((c) => c.name === "mediarr_session")!.value}`;
};
const setGrant = (granted: boolean) =>
  call(adminCookie, "PUT", `/admin/users/${adminId}/adult-access`, {
    granted,
    adminPassword: PASSWORD,
  });

const LISTS = [
  "/events?limit=500",
  "/jobs?limit=500",
  "/downloads?limit=100",
  "/decisions?limit=100",
  "/activity/active?limit=100",
  "/activity/history?limit=100",
  "/activity/attention?limit=100",
  "/search/attempts?limit=100",
];

/** Every list body, concatenated, for canary/id assertions. */
async function listBodies(cookie: string): Promise<string> {
  const bodies: string[] = [];
  for (const url of LISTS) {
    const res = await call(cookie, "GET", url);
    expect(res.statusCode, `${url}: ${res.body}`).toBe(200);
    bodies.push(res.body);
  }
  return bodies.join("\n");
}

/** 404 for a hidden row; a viewer may instead be refused by role (403), which names no row. */
const NOT_VISIBLE = [403, 404];

async function expectHidden(cookie: string, notVisible: number[] = [404]): Promise<void> {
  const all = await listBodies(cookie);
  expect(all).not.toContain(CANARY);
  expect(all).not.toContain(sceneRef);
  expect(all).not.toContain(privateCorrelation);
  for (const id of hiddenIds()) expect(all, id).not.toContain(id);
  // the public control rows are still there: the filter is not a blanket drop
  expect(all).toContain(ids.publicEvent);
  expect(all).toContain(ids.publicJob);
  for (const url of [
    `/jobs/${ids.adultTypeJob}`,
    `/jobs/${ids.adultRefJob}`,
    `/activity/grab:${ids.adultGrab}`,
    `/activity/job:${ids.adultRefJob}`,
    `/decisions/${ids.decision}/replay`,
  ])
    expect(notVisible, url).toContain((await call(cookie, "GET", url)).statusCode);
  expect(notVisible).toContain(
    (await call(cookie, "POST", `/jobs/${ids.adultRefJob}/cancel`)).statusCode
  );
  // adult-ref search entry points answer 404 before any search runs
  expect(
    (await call(cookie, "POST", "/search/acquire", { resourceRef: sceneRef })).statusCode
  ).toBeOneOf(notVisible);
  expect(
    (
      await call(cookie, "POST", "/search/acquire-candidate", {
        resourceRef: sceneRef,
        groupKey: "x",
        attemptId: randomUUID(),
      })
    ).statusCode
  ).toBeOneOf(notVisible);
  expect(
    (await call(cookie, "GET", `/search/interactive/stream?resourceRef=${encodeURIComponent(sceneRef)}`))
      .statusCode
  ).toBeOneOf(notVisible);
  expect(
    (await call(cookie, "GET", `/search/soulseek?resourceRef=${encodeURIComponent(sceneRef)}`))
      .statusCode
  ).toBeOneOf(notVisible);
}

/** Opens the live SSE stream, appends events once connected, and returns what arrived. */
async function sseCapture(cookie: string, onConnected?: () => Promise<void>): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    const req = http.get(`${baseUrl}/api/v1/events/stream`, { headers: { cookie } }, (res) => {
      res.setEncoding("utf8");
      let fired = false;
      res.on("data", (chunk: string) => {
        body += chunk;
        if (fired || !body.includes(": connected")) return;
        fired = true;
        void (async () => {
          await onConnected?.();
          // let the connect-time scope resolve
          await new Promise((r) => setTimeout(r, 150));
          await runtime.events.append("adult.scene.live", {
            resourceRef: sceneRef,
            payload: { note: CANARY },
          });
          await runtime.events.append("search.live", {
            correlationId: privateCorrelation,
            payload: { note: `${CANARY}-private` },
          });
          await runtime.engine.enqueue("adult.search-wanted", { note: CANARY });
          await runtime.events.append("system.live_public", { payload: { note: "public-live" } });
          await new Promise((r) => setTimeout(r, 300));
          req.destroy();
          resolve(body);
        })().catch(reject);
      });
    });
    req.on("error", (error) => {
      if (body) resolve(body);
      else reject(error);
    });
  });
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-adult-privacy-a-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { dataDir: tmp });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: PASSWORD },
  });
  adminCookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  adminId = (await call(adminCookie, "GET", "/auth/session")).json().user.id;
  await call(adminCookie, "POST", "/admin/users", {
    username: "viewer",
    password: PASSWORD,
    role: "user",
    adminPassword: PASSWORD,
  });
  viewerCookie = await login("viewer", PASSWORD);

  const db = dbCtx.handle.db;
  const now = nowIso();
  // adult-ref event (classifier registers its correlation as well)
  ids.adultEvent = (
    await runtime.events.append("search.interactive_started", {
      correlationId: randomUUID(),
      resourceRef: sceneRef,
      payload: { note: CANARY },
    })
  ).id;
  // a private correlation with a ref-less event, written directly (no classifier involved)
  await db
    .insertInto("privacy_correlations")
    .values({ correlation_id: privateCorrelation, scope: "adult", created_at: now })
    .execute();
  ids.privateEvent = randomUUID();
  await db
    .insertInto("events")
    .values({
      id: ids.privateEvent,
      type: "search.interactive_started",
      occurred_at: now,
      correlation_id: privateCorrelation,
      resource_ref: null,
      job_id: null,
      payload: JSON.stringify({ note: `${CANARY}-private` }),
    })
    .execute();
  ids.publicEvent = (
    await runtime.events.append("system.public_control", { payload: { note: "public" } })
  ).id;
  ids.adultTypeJob = await runtime.engine.enqueue("adult.search-wanted", { note: CANARY });
  ids.adultRefJob = await runtime.engine.enqueue("acquire.search", { note: CANARY }, {
    resourceRef: sceneRef,
  });
  ids.publicJob = await runtime.engine.enqueue("public.control", {}, { resourceRef: "movie:control" });

  const grab = (id: string, ref: string | null, correlation: string) => ({
    id,
    release_title: `${CANARY}.Release`,
    resource_ref: ref,
    indexer_id: null,
    download_client_id: null,
    external_client_job_id: null,
    status: "downloading" as const,
    grabbed_at: now,
    completed_at: null,
    import_plan_id: null,
    correlation_id: correlation,
    stall_strikes: null,
    last_progress: 0.5,
    last_progress_at: now,
    failure_reason: null,
    output_path: null,
    representation_slot: null,
    representation_slot_id: null,
    representation_slot_key: null,
    idempotency_key: null,
  });
  await db
    .insertInto("grabs")
    .values([grab(ids.adultGrab, sceneRef, randomUUID()), grab(ids.privateGrab, null, privateCorrelation)])
    .execute();
  await db
    .insertInto("decision_snapshots")
    .values({
      id: ids.decision,
      resource_ref: sceneRef,
      search_attempt_id: null,
      profile_id: null,
      config_fingerprint: "fp",
      candidates: JSON.stringify([{ title: `${CANARY}.Candidate` }]),
      winner_title: `${CANARY}.Winner`,
      decided_at: now,
      correlation_id: randomUUID(),
      policy: null,
      policy_version: null,
      ranking: null,
      inputs: null,
    })
    .execute();
  const attempt = (id: string, ref: string | null, correlation: string) => ({
    id,
    intent: JSON.stringify({ domain: "adult", title: CANARY }),
    intent_hash: id,
    trigger: "interactive" as const,
    resource_ref: ref,
    representation_slot: null,
    plan: "[]",
    dispatched_count: 0,
    skipped_count: 0,
    result_count: 0,
    group_count: 0,
    duration_ms: 1,
    outcome: "completed" as const,
    started_at: now,
    correlation_id: correlation,
  });
  await db
    .insertInto("search_attempts")
    .values([attempt(ids.attempt, sceneRef, randomUUID()), attempt(ids.privateAttempt, null, privateCorrelation)])
    .execute();
  await setAdultEnabled(db, true);
}, 120_000);
afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("adult privacy filters (slice 2, part A)", () => {
  it("the classifier registers adult correlations atomically with the job and the event", async () => {
    const db = dbCtx.handle.db;
    const correlationOf = async (jobId: string) =>
      (await db.selectFrom("jobs").select("correlation_id").where("id", "=", jobId).executeTakeFirstOrThrow())
        .correlation_id;
    const registered = async (correlationId: string) =>
      (await db
        .selectFrom("privacy_correlations")
        .select("scope")
        .where("correlation_id", "=", correlationId)
        .executeTakeFirst())?.scope ?? null;
    expect(await registered(await correlationOf(ids.adultRefJob))).toBe("adult");
    expect(await registered(await correlationOf(ids.adultTypeJob))).toBe("adult");
    expect(await registered(await correlationOf(ids.publicJob))).toBeNull();

    const inTransaction = await db.transaction().execute(async (trx) =>
      runtime.engine.enqueueInTransaction(trx, "acquire.search", {}, { resourceRef: sceneRef })
    );
    expect(await registered(await correlationOf(inTransaction.id))).toBe("adult");
    // a rolled-back registration leaves neither the job nor the correlation behind
    const rolledBack = randomUUID();
    await db
      .transaction()
      .execute(async (trx) => {
        await runtime.engine.enqueueInTransaction(trx, "acquire.search", {}, {
          resourceRef: sceneRef,
          correlationId: rolledBack,
        });
        throw new Error("rollback");
      })
      .catch(() => undefined);
    expect(await registered(rolledBack)).toBeNull();

    const eventCorrelation = randomUUID();
    await runtime.events.append("adult.scene.updated", { correlationId: eventCorrelation });
    expect(await registered(eventCorrelation)).toBe("adult");
    expect(await runtime.privateCorrelations.isPrivate(eventCorrelation)).toBe(true);
    expect(await runtime.privateCorrelations.isPrivate(privateCorrelation)).toBe(true);
    expect(await runtime.privateCorrelations.isPrivate(randomUUID())).toBe(false);
  });

  it("hides a newly durable private correlation despite a warmed negative fanout cache", async () => {
    await setGrant(false);
    const correlationId = randomUUID();
    expect(await runtime.privateCorrelations.isPrivate(correlationId)).toBe(false);
    const live = await sseCapture(adminCookie, async () => {
      // This registration is made by an owning service transaction, not the engine classifier.
      await registerPrivacyCorrelation(dbCtx.handle.db, correlationId, "adult");
      await runtime.events.append("system.newly_private", {
        correlationId,
        payload: { note: "CANARY-NEWLY-SEALED-DUPLICATE" },
      });
    });
    expect(live).toContain("public-live");
    expect(live).not.toContain("CANARY-NEWLY-SEALED-DUPLICATE");
  });

  it("(a) hides every adult row from users without the permission, administrators included", async () => {
    await expectHidden(adminCookie);
    await expectHidden(viewerCookie, NOT_VISIBLE);
    const live = await sseCapture(adminCookie);
    expect(live).toContain("public-live");
    expect(live).not.toContain(CANARY);
    expect(live).not.toContain(sceneRef);
    expect(live).not.toContain("adult.");
  });

  it("(b) hides them from a permitted administrator while the domain is disabled", async () => {
    expect((await setGrant(true)).statusCode).toBe(200);
    await setAdultEnabled(dbCtx.handle.db, false);
    await expectHidden(adminCookie);
    const live = await sseCapture(adminCookie);
    expect(live).toContain("public-live");
    expect(live).not.toContain(CANARY);
  });

  it("(c) shows them to a permitted administrator in an enabled domain", async () => {
    await setAdultEnabled(dbCtx.handle.db, true);
    const all = await listBodies(adminCookie);
    expect(all).toContain(CANARY);
    for (const id of hiddenIds()) expect(all, id).toContain(id);
    for (const url of [
      `/jobs/${ids.adultTypeJob}`,
      `/jobs/${ids.adultRefJob}`,
      `/activity/grab:${ids.adultGrab}`,
      `/decisions/${ids.decision}/replay`,
    ])
      expect((await call(adminCookie, "GET", url)).statusCode, url).toBe(200);
    const live = await sseCapture(adminCookie);
    expect(live).toContain(CANARY);
    expect(live).toContain(sceneRef);
    expect(live).toContain("adult.search-wanted");
    // the viewer still sees nothing, with the domain on
    await expectHidden(viewerCookie, NOT_VISIBLE);
  });

  it("strips releases in categories 6000-6999 from search events outside the scope", () => {
    const group = (key: string, categories: number[]) => ({
      key,
      title: key,
      sizeBytes: 1,
      infohash: null,
      bestSeeders: 1,
      sources: [
        {
          indexerId: "i",
          indexerName: "i",
          title: key,
          guid: key,
          downloadUrl: null,
          magnetUrl: null,
          infohash: null,
          sizeBytes: 1,
          publishDate: null,
          seeders: 1,
          leechers: 0,
          categories,
          flags: [],
        },
      ],
    });
    const stripped = withoutAdultReleases({
      type: "results",
      indexerId: "i",
      newGroups: [group("movie", [2000]), group("adult", [2000, 6010])],
      updatedGroups: [group("adult-6000", [6000]), group("tv", [5000, 7000])],
    });
    expect(stripped).toMatchObject({
      newGroups: [{ key: "movie" }],
      updatedGroups: [{ key: "tv" }],
    });
    const done = withoutAdultReleases({
      type: "done",
      attemptId: "a",
      fromCache: false,
      groups: [group("adult", [6999]), group("ok", [6999 + 1])],
    });
    expect(done).toMatchObject({ groups: [{ key: "ok" }] });
  });
});
