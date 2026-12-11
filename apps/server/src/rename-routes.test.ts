import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { MovieRepository } from "@mediarr/domain";
import { isWithin, statIdentity } from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

it("guards every rename mutation by authentication, role and Observe without admitting jobs", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-rename-routes-"));
  const ctx = await createSqliteTestDb();
  const runtime = createRuntime(ctx.handle.db, { dataDir: dir, masterKey: "42".repeat(32) });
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
    await createUser(ctx.handle.db, {
      username: "viewer",
      password: "correct-horse-viewer",
      role: "user",
    });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "viewer", password: "correct-horse-viewer" },
    });
    const viewer = `mediarr_session=${login.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`;
    const token = "a".repeat(64);
    const requests = [
      { route: "apply", payload: { resourceRef: "movie:missing", fileAssetId: "missing", token } },
      { route: "recover", payload: { planId: `rename-${token}` } },
      { route: "resume", payload: { planId: `rename-${token}` } },
      { route: "cancel", payload: { planId: `rename-${token}` } },
    ];
    for (const request of requests) {
      const options = {
        method: "POST" as const,
        url: `/api/v1/library/rename-${request.route}`,
        payload: request.payload,
      };
      expect((await app.inject(options)).statusCode).toBe(401);
      expect((await app.inject({ ...options, headers: { cookie: viewer } })).statusCode).toBe(403);
    }
    await runtime.mode.setObserve(true);
    const denied = await app.inject({
      method: "POST",
      url: "/api/v1/library/rename-apply",
      headers: { cookie: admin },
      payload: requests[0]!.payload,
    });
    expect(denied.statusCode, denied.body).toBe(503);
    const list = await app.inject({
      method: "GET",
      url: "/api/v1/library/rename-operations?resourceRef=movie:missing",
      headers: { cookie: admin },
    });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json()).toEqual({ operations: [] });
    await runtime.mode.setObserve(false);
    const arbitrary = await app.inject({
      method: "POST",
      url: "/api/v1/library/rename-apply",
      headers: { cookie: admin },
      payload: { ...requests[0]!.payload, sourcePath: "C:/unreviewed.mkv" },
    });
    expect(arbitrary.statusCode).toBe(400);
    expect(await ctx.handle.db.selectFrom("rename_operations").selectAll().execute()).toEqual([]);
    expect(
      await ctx.handle.db
        .selectFrom("jobs")
        .select("id")
        .where("type", "in", ["library.rename", "library.rename-recover", "library.rename-resume"])
        .execute()
    ).toEqual([]);

    // Disposable bytes exercise the real HTTP review -> admission -> worker -> journal path.
    mkdirSync(runtime.libraryRoots.movie, { recursive: true });
    const source = path.join(runtime.libraryRoots.movie, "before.mkv");
    writeFileSync(source, "synthetic HTTP rename");
    const identity = await statIdentity(source);
    const fileId = randomUUID();
    const movies = new MovieRepository(ctx.handle.db);
    const movieId = await movies.create({ title: "HTTP Rename", year: 2026 });
    const edition = await ctx.handle.db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", movieId)
      .executeTakeFirstOrThrow();
    await ctx.handle.db
      .insertInto("file_assets")
      .values({
        id: fileId,
        path: source,
        size_bytes: identity.sizeBytes,
        mtime: identity.mtime,
        device_id: identity.deviceId,
        inode: identity.inode,
        link_count: 1,
        media_info: null,
        discovered_at: nowIso(),
        verified_at: nowIso(),
        missing_since: null,
        created_at: nowIso(),
        updated_at: nowIso(),
        quick_hash: null,
        import_quality: "Bluray-1080p",
        import_revision: null,
        post_processing_until: null,
      })
      .execute();
    await movies.attachFile(edition.id, fileId);
    await ctx.handle.db
      .insertInto("app_settings")
      .values({
        key: "naming.movieFile",
        value: "{MovieTitle} ({Year}) - {Quality}",
        updated_at: nowIso(),
      })
      .execute();
    const review = await app.inject({
      method: "GET",
      url: `/api/v1/library/rename-review?resourceRef=movie:${movieId}&fileAssetId=${fileId}`,
      headers: { cookie: admin },
    });
    expect(review.statusCode, review.body).toBe(200);
    const approved = review.json();
    const apply = await app.inject({
      method: "POST",
      url: "/api/v1/library/rename-apply",
      headers: { cookie: admin },
      payload: { resourceRef: `movie:${movieId}`, fileAssetId: fileId, token: approved.token },
    });
    expect(apply.statusCode, apply.body).toBe(202);
    const { planId, jobId } = apply.json();
    await runtime.engine.start();
    await expect
      .poll(
        async () =>
          (
            await ctx.handle.db
              .selectFrom("jobs")
              .select("status")
              .where("id", "=", jobId)
              .executeTakeFirstOrThrow()
          ).status,
        { timeout: 15000 }
      )
      .toBe("succeeded");
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(approved.files[0].targetPath, "utf8")).toBe("synthetic HTTP rename");
    expect((await runtime.renameOperations.list(`movie:${movieId}`)).operations[0]).toMatchObject({
      planId,
      status: "completed",
      fileAssetId: fileId,
    });
    expect(
      (
        await ctx.handle.db
          .selectFrom("file_assets")
          .select("path")
          .where("id", "=", fileId)
          .executeTakeFirstOrThrow()
      ).path
    ).toBe(approved.files[0].targetPath);
  } finally {
    await runtime.stop();
    await app.close();
    await ctx.cleanup();
    if (!isWithin(tmpdir(), dir) || !path.basename(dir).startsWith("mediarr-rename-routes-"))
      throw new Error("Unsafe fixture cleanup");
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
