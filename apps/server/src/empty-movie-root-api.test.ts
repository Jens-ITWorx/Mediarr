import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import {
  MovieRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  readVideoRootOverrides,
} from "@mediarr/domain";
import { expect, it } from "vitest";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

it("prepares an empty movie root only for a current administrator in Observe", async () => {
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), "mediarr-empty-movie-root-"));
  const movieRoot = path.join(dir, "movies");
  const destination = path.join(movieRoot, "destination");
  await mkdir(destination, { recursive: true });
  const ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_DATA_DIR: dir,
    MEDIARR_MOVIE_ROOT: movieRoot,
    MEDIARR_MEDIA_ROOTS_READ_ONLY: "1",
  });
  const runtime = createRuntime(db, {
    dataDir: dir,
    masterKey: config.secretKey.reveal(),
    appConfig: config,
  });
  const app = await buildApp({
    config,
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(dir, "none"),
  });
  try {
    const password = "disposable-correct-horse-battery";
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password },
    });
    const cookie = (response: typeof setup) =>
      "mediarr_session=" + response.cookies.find((item) => item.name === "mediarr_session")!.value;
    const admin = { cookie: cookie(setup) };
    await createUser(db, { username: "operator", password, role: "operator" });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "operator", password },
    });
    const operator = { cookie: cookie(login) };

    const roots = new RootFolderRepository(db);
    const oldRoot = await roots.create({ domain: "movie", path: movieRoot, label: "Movies" });
    const targetRootFolderId = await roots.create({
      domain: "movie",
      path: destination,
      label: "Destination",
    });
    const profileId = await new RepresentationProfileRepository(db).create({
      name: "Empty movie setup",
      domain: "movie",
      slots: [
        {
          key: "default",
          label: "Default",
          qualityProfileId: null,
          rootFolderId: oldRoot,
          clientTag: null,
          required: true,
        },
      ],
    });
    const id = await new MovieRepository(db).create({
      title: "Synthetic empty movie",
      year: 2026,
      representationProfileId: profileId,
    });
    const resourceRef = `movie:${id}`;
    const override = { slotKey: "default", rootFolderId: targetRootFolderId, expectedRevision: 0 };
    const url = "/api/v1/library/empty-movie-root";
    const query = new URLSearchParams({
      resourceRef,
      targetRootFolderId,
      override: JSON.stringify(override),
    });
    const preview = (headers?: { cookie: string }) =>
      app.inject({ method: "GET", url: `${url}?${query}`, ...(headers ? { headers } : {}) });
    await runtime.mode.setObserve(true);
    expect((await preview()).statusCode).toBe(401);
    expect((await preview(operator)).statusCode).toBe(403);
    const reviewed = await preview(admin);
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    expect(reviewed.json()).toMatchObject({ policyOnly: true, rows: [], totalFiles: 0 });
    const { destinationReview } = reviewed.json<{ destinationReview: string }>();
    const payload = { resourceRef, targetRootFolderId, override, destinationReview };
    const apply = (headers?: { cookie: string }) =>
      app.inject({ method: "POST", url, ...(headers ? { headers } : {}), payload });
    expect((await apply()).statusCode).toBe(401);
    expect((await apply(operator)).statusCode).toBe(403);

    await runtime.mode.setObserve(false);
    expect((await apply(admin)).statusCode).toBe(503);
    await runtime.mode.setObserve(true);
    const takeoverKey = "migration.takeover.state";
    await db
      .insertInto("app_settings")
      .values({
        key: takeoverKey,
        value: JSON.stringify({ mode: "partial", version: 1 }),
        updated_at: nowIso(),
      })
      .execute();
    expect((await apply(admin)).statusCode).toBe(503);
    expect(await readVideoRootOverrides(db, { domain: "movie", id })).toEqual([]);

    await db
      .updateTable("app_settings")
      .set({
        value: JSON.stringify({ mode: "observe", version: 2 }),
      })
      .where("key", "=", takeoverKey)
      .execute();
    const applied = await apply(admin);
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json()).toEqual({ queued: [], policyOnly: true });
    expect(await readVideoRootOverrides(db, { domain: "movie", id })).toEqual([
      expect.objectContaining({
        root_folder_id: targetRootFolderId,
        revision: 2,
        pending_move_token: null,
      }),
    ]);
    expect(await db.selectFrom("rename_operations").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
    expect(await readdir(destination)).toEqual([]);
  } finally {
    await app.close();
    await runtime.stop();
    await ctx.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
