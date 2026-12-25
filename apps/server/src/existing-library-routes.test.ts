import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";
import { JOB_EFFECTS } from "./effects/jobEffects.js";

it("permits scoped admin library observations in Observe, with no arbitrary roots or continuation changes", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-existing-routes-"));
  for (const name of ["music", "books", "podcasts", "creators"])
    mkdirSync(path.join(dir, "media", name), { recursive: true });
  const ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const runtime = createRuntime(db, { dataDir: dir, masterKey: "42".repeat(32) });
  const app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
  });
  try {
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const admin = `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`;
    await runtime.mode.setObserve(true);
    const scan = (payload: object, cookie = admin) =>
      app.inject({
        method: "POST",
        url: "/api/v1/workbench/existing-libraries/scan",
        payload,
        headers: { cookie },
      });
    const roots = await app.inject({
      method: "GET",
      url: "/api/v1/workbench/existing-libraries",
      headers: { cookie: admin },
    });
    expect(roots.statusCode, roots.body).toBe(200);
    expect(roots.json().roots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "library:podcast", available: true }),
        expect.objectContaining({ id: "library:creator", available: true }),
        expect.objectContaining({ id: "library:comic", available: false }),
      ])
    );
    expect((await scan({ rootId: "library:comic", mode: "apply" })).statusCode).toBe(400);
    for (const payload of [
      { rootId: dir, mode: "apply" },
      { rootId: "library:movie", mode: "apply" },
      { rootId: "library:music", mode: "apply", path: dir },
      { rootId: "library:music", mode: "delete" },
    ])
      expect((await scan(payload)).statusCode).toBe(400);
    await createUser(db, { username: "viewer", password: "correct-horse-viewer", role: "user" });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "viewer", password: "correct-horse-viewer" },
    });
    const viewer = `mediarr_session=${login.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`;
    expect((await scan({ rootId: "library:music", mode: "apply" }, viewer)).statusCode).toBe(403);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/workbench/existing-libraries",
          headers: { cookie: viewer },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/workbench/existing-libraries/scan",
          payload: { rootId: "library:music", mode: "preview" },
        })
      ).statusCode
    ).toBe(401);
    expect(
      await db.selectFrom("jobs").select("id").where("type", "=", "library.scan-existing").execute()
    ).toHaveLength(0);

    const previousId = await runtime.engine.enqueue(
      "library.scan-existing",
      { rootId: "library:music", mode: "preview" },
      { resourceRef: "library:music" }
    );
    await db
      .updateTable("jobs")
      .set({
        status: "succeeded",
        result: JSON.stringify({
          rootId: "library:music",
          mode: "preview",
          cursor: "stored-cursor",
        }),
      })
      .where("id", "=", previousId)
      .execute();
    expect(
      (await scan({ rootId: "library:book", mode: "preview", continueJobId: previousId }))
        .statusCode
    ).toBe(409);
    expect(
      (await scan({ rootId: "library:music", mode: "apply", continueJobId: previousId })).statusCode
    ).toBe(409);
    expect(
      (await scan({ rootId: "library:music", mode: "preview", continueJobId: randomUUID() }))
        .statusCode
    ).toBe(409);
    const continuation = await scan({
      rootId: "library:music",
      mode: "preview",
      continueJobId: previousId,
    });
    expect(continuation.statusCode, continuation.body).toBe(200);
    const queued = await db
      .selectFrom("jobs")
      .selectAll()
      .where("id", "=", continuation.json().jobId)
      .executeTakeFirstOrThrow();
    expect(queued.workload).toBe("archival");
    await db
      .updateTable("jobs")
      .set({ waiting_reason: "pool capacity" })
      .where("id", "=", queued.id)
      .execute();
    const listing = await app.inject({
      method: "GET",
      url: "/api/v1/workbench/existing-libraries",
      headers: { cookie: admin },
    });
    expect(listing.json().jobs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: queued.id, waitingReason: "pool capacity" }),
      ])
    );
    const cancel = (id: string, cookie = admin) =>
      app.inject({
        method: "POST",
        url: `/api/v1/workbench/existing-libraries/jobs/${id}/cancel`,
        headers: { cookie },
      });
    expect((await cancel(queued.id, viewer)).statusCode).toBe(403);
    const unrelated = await runtime.engine.enqueue("library.enrich-sweep", {});
    expect((await cancel(unrelated)).statusCode).toBe(404);
    expect((await cancel(randomUUID())).statusCode).toBe(404);
    expect((await cancel(queued.id)).statusCode).toBe(200);
    expect((await runtime.engine.get(queued.id))?.cancel_requested).toBe(1);
    expect(JSON.parse(queued.payload)).toEqual({
      rootId: "library:music",
      mode: "preview",
      cursor: "stored-cursor",
    });
    // Synthetic continuation is only a route contract fixture, so do not execute it.
    await db.updateTable("jobs").set({ status: "cancelled" }).where("id", "=", queued.id).execute();

    const empty = await scan({ rootId: "library:podcast", mode: "apply" });
    expect(empty.statusCode, empty.body).toBe(200);
    expect(JOB_EFFECTS["library.scan-existing"]).toBe("EXTERNAL_READ");
    await expect(runtime.engine.enqueue("acquire.search", {})).rejects.toMatchObject({
      code: "EFFECT_DENIED",
    });
    await runtime.engine.start();
    await vi.waitFor(
      async () => {
        const job = await db
          .selectFrom("jobs")
          .selectAll()
          .where("id", "=", empty.json().jobId)
          .executeTakeFirstOrThrow();
        expect(job.status, job.error ?? "").toBe("succeeded");
        expect(JSON.parse(job.result!)).toMatchObject({
          rootId: "library:podcast",
          mode: "apply",
          registered: 0,
          ownershipReconciled: 0,
          examined: 0,
          complete: true,
        });
      },
      { timeout: 8000, interval: 50 }
    );
    for (let index = 0; index < 1001; index++) {
      writeFileSync(
        path.join(dir, "media", "podcasts", `episode-${String(index).padStart(4, "0")}.mp3`),
        "unidentified fixture"
      );
    }
    const paginated = await scan({ rootId: "library:podcast", mode: "apply" });
    expect(paginated.statusCode, paginated.body).toBe(200);
    await vi.waitFor(
      async () => {
        const job = await db
          .selectFrom("jobs")
          .selectAll()
          .where("id", "=", paginated.json().jobId)
          .executeTakeFirstOrThrow();
        expect(job.status, job.error ?? "").toBe("succeeded");
        const report = JSON.parse(job.result!);
        expect(report).toMatchObject({
          rootId: "library:podcast",
          mode: "apply",
          examined: 1001,
          registered: 0,
          matched: 0,
          review: 1001,
          complete: true,
          cursor: null,
        });
        expect(report.examples).toHaveLength(100);
      },
      { timeout: 20000, interval: 100 }
    );
    expect(await db.selectFrom("file_assets").select("id").execute()).toHaveLength(0);
    expect(
      (
        await db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "runtime.denyAllSideEffects")
          .executeTakeFirstOrThrow()
      ).value
    ).toBe("1");
  } finally {
    await runtime.stop();
    await app.close();
    await ctx.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

it("reads every folder with registered files again each week, and no other folder", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-scan-sweep-"));
  for (const name of ["music", "podcasts"]) mkdirSync(path.join(dir, "media", name), { recursive: true });
  const ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const runtime = createRuntime(db, { dataDir: dir, masterKey: "42".repeat(32) });
  try {
    const now = new Date().toISOString();
    const music = runtime.workbench.roots().find((root) => root.id === "library:music")!;
    await db.insertInto("file_assets").values({
      id: randomUUID(), path: path.join(music.path, "ABBA", "01.flac"), size_bytes: 1, mtime: null, media_info: null,
      discovered_at: now, verified_at: now, missing_since: null, created_at: now, updated_at: now,
    } as never).execute();
    const sweep = await runtime.engine.enqueue("library.scan-sweep", null);
    await runtime.engine.start();
    await vi.waitFor(async () => {
      expect((await runtime.engine.get(sweep))?.status).toBe("succeeded");
    }, { timeout: 15_000, interval: 50 });
    const scans = await db.selectFrom("jobs").select(["resource_ref", "payload"]).where("type", "=", "library.scan-existing").execute();
    expect(scans.map((scan) => [scan.resource_ref, JSON.parse(scan.payload)])).toEqual([
      ["library:music", { rootId: "library:music", mode: "apply" }],
    ]);
  } finally {
    await runtime.engine.stop();
    await ctx.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
