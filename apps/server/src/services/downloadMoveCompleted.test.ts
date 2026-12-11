import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createRuntime } from "./runtime.js";
import { buildApp } from "../app.js";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import {
  AdapterRegistry,
  capabilityTable,
  completeTorrentInventory,
  type ClientJob,
  type DownloadClientAdapter,
  type ClientMoveCompletedState,
} from "@mediarr/download-clients";
import { EffectBroker, assertCapability } from "@mediarr/effects";
import { DownloadMoveCompletedService } from "./downloadMoveCompleted.js";
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function fixture() {
  const ctx = await createSqliteTestDb();
  cleanups.push(() => ctx.cleanup());
  const db = ctx.handle.db;
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-move-control-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const downloads = path.join(dir, "downloads"),
    content = path.join(downloads, "Release"),
    target = path.join(downloads, "Complete");
  await mkdir(content, { recursive: true });
  await mkdir(target);
  await writeFile(path.join(content, "movie.mkv"), "test");
  const id = randomUUID(),
    externalId = "a".repeat(40),
    at = nowIso(),
    mappings = [{ remotePrefix: "/remote", localPrefix: downloads }];
  await db
    .insertInto("download_clients")
    .values({
      id,
      name: "Fixture",
      kind: "move-fixture",
      enabled: 1,
      priority: 0,
      host: "fixture.invalid",
      port: 1,
      use_ssl: 0,
      url_base: null,
      username: null,
      password: null,
      api_key: null,
      category: null,
      settings: JSON.stringify({ pathMappings: mappings }),
      created_at: at,
      updated_at: at,
    })
    .execute();
  const job: ClientJob = {
    externalId,
    name: "Release",
    state: "completed",
    progress: 1,
    sizeBytes: 4,
    uploadedBytes: 0,
    ratio: 0,
    seedingTimeSeconds: 0,
    etaSeconds: 0,
    category: null,
    savePath: "/remote",
    contentPath: "/remote/Release",
    seeding: false,
    errorMessage: null,
  };
  let native: ClientMoveCompletedState = {
      mode: "relocate-now",
      enabled: true,
      path: "/remote",
      canDisable: false,
      totalSizeBytes: 4,
    },
    uncertain = false,
    allowed = true,
    scope = "current-admin-session",
    calls = 0,
    hook: (() => Promise<void>) | null = null;
  const adapter: DownloadClientAdapter = {
    kind: "move-fixture",
    capabilities: capabilityTable("torrent", { supportsMoveCompleted: true, reportsFiles: true }),
    testConnection: async () => ({ ok: true, message: "fixture" }),
    add: async () => ({ externalId }),
    getJobs: async () => [job],
    getJobsSnapshot: async () => completeTorrentInventory([job]),
    getFiles: async () => [
      {
        index: 0,
        path: "Release/movie.mkv",
        sizeBytes: 4,
        progress: job.progress,
        priority: "normal",
      },
    ],
    getMoveCompleted: async () => native,
    setMoveCompleted: async (cap, _config, _id, options) => {
      assertCapability(cap, "EXTERNAL_MUTATION", "download.setMoveCompleted");
      calls++;
      if (uncertain) throw new Error("private-client-lost-ack");
      native = { ...native, enabled: options.enabled, path: options.path ?? null };
    },
  };
  const registry = new AdapterRegistry();
  registry.register(adapter);
  const service = new DownloadMoveCompletedService(db, {
    clientRegistry: registry,
    effectBroker: new EffectBroker({
      authorize: async () => ({
        allowed,
        planOnly: false,
        mode: allowed ? "Managed" : "Observe",
        reason: "fixture",
      }),
    }),
    roots: () => [{ id: "downloads", kind: "downloads", path: downloads, writable: false }],
    protectedPaths: () => [],
    allowTargets: () => true,
  });
  const access = async () => {
    if (hook) await hook();
    return { key: scope, adult: false, actorUserId: "fixture-admin" };
  };
  const authorize = async () => {
    if (!allowed) throw new Error("held");
  };
  const preview = () =>
    service.preview(
      id,
      externalId,
      { enabled: true, target: { rootId: "downloads", relativePath: "Complete" } },
      access
    );
  return {
    ctx,
    adapter,
    db,
    service,
    id,
    externalId,
    dir,
    downloads,
    content,
    target,
    job,
    preview,
    access,
    authorize,
    setUncertain: (v: boolean) => {
      uncertain = v;
    },
    setAllowed: (v: boolean) => {
      allowed = v;
    },
    setScope: (v: string) => {
      scope = v;
    },
    setHook: (v: typeof hook) => {
      hook = v;
    },
    setNative: (v: ClientMoveCompletedState) => {
      native = v;
    },
    calls: () => calls,
  };
}
it("OP041 exact complete payload review moves once and durable operation replay never invokes the client again", async () => {
  const f = await fixture(),
    review = await f.preview();
  expect(review.state).toBe("ready");
  expect(review.effect).toBe("move-completed-data-now");
  expect(JSON.stringify(review)).not.toContain(f.downloads);
  const request = {
    reviewToken: review.reviewToken,
    expectedRevision: review.revision,
    operationId: randomUUID(),
    confirmed: true,
  };
  expect(await f.service.apply(f.id, f.externalId, request, f.access, f.authorize)).toMatchObject({
    outcome: "acknowledged",
    confirmedNativeState: true,
    bytesMoved: "not-certified",
    automaticRetry: false,
  });
  expect(await f.service.apply(f.id, f.externalId, request, f.access, f.authorize)).toMatchObject({
    outcome: "acknowledged",
  });
  expect(f.calls()).toBe(1);
});
it("OP041 current target collision, partial payload and scope drift refuse before native mutation", async () => {
  const f = await fixture();
  f.job.progress = 0.5;
  expect(await f.preview()).toMatchObject({ state: "held", blockedReason: "not-completed" });
  f.job.progress = 1;
  await mkdir(path.join(f.target, "Release"));
  await writeFile(path.join(f.target, "Release/movie.mkv"), "other");
  expect(await f.preview()).toMatchObject({ state: "held", blockedReason: "destination-occupied" });
  await rm(path.join(f.target, "Release"), { recursive: true });
  const review = await f.preview();
  await writeFile(path.join(f.content, "unrelated.txt"), "other");
  await expect(
    f.service.apply(
      f.id,
      f.externalId,
      {
        reviewToken: review.reviewToken,
        expectedRevision: review.revision,
        operationId: randomUUID(),
        confirmed: true,
      },
      f.access,
      f.authorize
    )
  ).rejects.toMatchObject({ reason: "source-in-use" });
  expect(f.calls()).toBe(0);
});
it("OP041 durable unknown client outcome blocks another relocation", async () => {
  const f = await fixture();
  f.setUncertain(true);
  const review = await f.preview(),
    operationId = randomUUID();
  const result = await f.service.apply(
    f.id,
    f.externalId,
    {
      reviewToken: review.reviewToken,
      expectedRevision: review.revision,
      operationId,
      confirmed: true,
    },
    f.access,
    f.authorize
  );
  expect(result.outcome).toBe("outcome-unknown");
  expect(await f.service.status(f.id, f.externalId, operationId, f.access)).toEqual(result);
  const second = await f.preview();
  await expect(
    f.service.apply(
      f.id,
      f.externalId,
      {
        reviewToken: second.reviewToken,
        expectedRevision: second.revision,
        operationId: randomUUID(),
        confirmed: true,
      },
      f.access,
      f.authorize
    )
  ).rejects.toMatchObject({ reason: "outcome-unknown" });
  expect(f.calls()).toBe(1);
});
it("OP041 future Deluge policy does not masquerade as immediate relocation and Observe never dispatches", async () => {
  const f = await fixture();
  f.setNative({
    mode: "after-completion",
    enabled: false,
    path: null,
    canDisable: true,
    totalSizeBytes: 4,
  });
  f.job.state = "downloading";
  f.job.progress = 0.5;
  const review = await f.preview();
  expect(review).toMatchObject({
    state: "ready",
    effect: "configure-future-completion",
    mode: "after-completion",
  });
  f.setAllowed(false);
  await expect(
    f.service.apply(
      f.id,
      f.externalId,
      {
        reviewToken: review.reviewToken,
        expectedRevision: review.revision,
        operationId: randomUUID(),
        confirmed: true,
      },
      f.access,
      f.authorize
    )
  ).rejects.toMatchObject({ statusCode: 503 });
  expect(f.calls()).toBe(0);
});
it("OP041 actual API keeps raw paths closed, previews in Observe and rechecks sessions after native reads", async () => {
  const f = await fixture(),
    runtime = createRuntime(f.db, { dataDir: f.dir });
  runtime.downloadMoveCompleted = f.service;
  const app = await buildApp({
    config: loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: f.dir,
      MEDIARR_LOG_LEVEL: "error",
    }),
    dbHandle: f.ctx.handle,
    runtime,
    webDistDir: path.join(f.dir, "no-dist"),
  });
  try {
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "download-move-fixture-secret" },
    });
    expect(setup.statusCode, setup.body).toBe(200);
    const headers = {
        cookie: `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`,
      },
      base = `/api/v1/download-clients/${f.id}/jobs/${f.externalId}/move-completed`;
    const input = { enabled: true, target: { rootId: "downloads", relativePath: "Complete" } };
    await runtime.mode.setObserve(true);
    const preview = await app.inject({
      method: "POST",
      url: `${base}/preview`,
      headers,
      payload: input,
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.headers["cache-control"]).toBe("no-store");
    expect(preview.json().state).toBe("ready");
    expect(preview.body).not.toContain(f.downloads);
    const request = {
      reviewToken: preview.json().reviewToken,
      expectedRevision: preview.json().revision,
      operationId: randomUUID(),
      confirmed: true,
    };
    expect(
      (await app.inject({ method: "PUT", url: base, headers, payload: request })).statusCode
    ).toBe(503);
    expect(f.calls()).toBe(0);
    await runtime.mode.setObserve(false);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: base,
          headers,
          payload: { enabled: true, path: "/unreviewed" },
        })
      ).statusCode
    ).toBe(400);

    const read = f.adapter.getMoveCompleted!;
    vi.spyOn(f.adapter, "getMoveCompleted").mockImplementationOnce(async (...args) => {
      const value = await read(...args);
      await f.db.deleteFrom("sessions").execute();
      return value;
    });
    const revoked = await app.inject({
      method: "POST",
      url: `${base}/preview`,
      headers,
      payload: input,
    });
    expect(revoked.statusCode, revoked.body).toBe(403);
    expect(revoked.body).not.toContain("reviewToken");
    expect(f.calls()).toBe(0);
    const login = async (username = "admin") => {
      const result = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { username, password: "download-move-fixture-secret" },
      });
      expect(result.statusCode, result.body).toBe(200);
      return {
        cookie: `mediarr_session=${result.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`,
      };
    };
    const firstSession = await login(),
      ready = await app.inject({
        method: "POST",
        url: `${base}/preview`,
        headers: firstSession,
        payload: input,
      });
    expect(ready.statusCode, ready.body).toBe(200);
    f.setUncertain(true);
    const operationId = randomUUID(),
      unknown = await app.inject({
        method: "PUT",
        url: base,
        headers: firstSession,
        payload: {
          reviewToken: ready.json().reviewToken,
          expectedRevision: ready.json().revision,
          operationId,
          confirmed: true,
        },
      });
    expect(unknown.statusCode, unknown.body).toBe(200);
    expect(unknown.json().outcome).toBe("outcome-unknown");
    expect(f.calls()).toBe(1);
    await f.db.deleteFrom("sessions").execute();
    const nextSession = await login();
    expect(nextSession.cookie).not.toBe(firstSession.cookie);
    const recovered = await app.inject({
      url: `${base}/operations/${operationId}`,
      headers: nextSession,
    });
    expect(recovered.statusCode, recovered.body).toBe(200);
    expect(recovered.json()).toEqual(unknown.json());
    expect(recovered.headers["cache-control"]).toBe("no-store");
    expect(f.calls()).toBe(1);
    const owner = await f.db
      .selectFrom("users")
      .selectAll()
      .where("username", "=", "admin")
      .executeTakeFirstOrThrow();
    await f.db
      .insertInto("users")
      .values({ ...owner, id: randomUUID(), username: "other-admin" })
      .execute();
    const other = await app.inject({
      url: `${base}/operations/${operationId}`,
      headers: await login("other-admin"),
    });
    expect(other.statusCode, other.body).toBe(409);
    expect(other.body).not.toContain("outcome-unknown");
    await f.db.updateTable("users").set({ role: "user" }).where("id", "=", owner.id).execute();
    expect(
      (await app.inject({ url: `${base}/operations/${operationId}`, headers: nextSession }))
        .statusCode
    ).toBe(403);
    expect(f.calls()).toBe(1);
  } finally {
    await app.close();
    await runtime.stop();
    vi.restoreAllMocks();
  }
});
