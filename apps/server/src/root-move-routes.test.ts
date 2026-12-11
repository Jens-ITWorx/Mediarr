import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import {
  MovieRepresentationRepository,
  MovieRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import { isWithin, statIdentity } from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";
import { RenamePreviewService } from "./services/renamePreview.js";

it("guards root moves by role and Observe, refuses adult roots, and moves through the journal", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-root-move-routes-"));
  const ctx = await createSqliteTestDb();
  const runtime = createRuntime(ctx.handle.db, { dataDir: dir, masterKey: "42".repeat(32) });
  const app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
  });
  try {
    await app.ready();
    const db = ctx.handle.db;
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const admin = `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`;
    await createUser(db, { username: "viewer", password: "correct-horse-viewer", role: "user" });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "viewer", password: "correct-horse-viewer" },
    });
    const viewer = `mediarr_session=${login.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`;

    // Disposable fixture: one registered Movie root holding two sibling root folders; the
    // profile's HD slot was changed from Movies to Archive, so the files must realign.
    const movieRoot = runtime.libraryRoots.movie;
    const current = path.join(movieRoot, "current");
    const archive = path.join(movieRoot, "archive");
    mkdirSync(current, { recursive: true });
    mkdirSync(archive, { recursive: true });
    const roots = new RootFolderRepository(db);
    const rootA = await roots.create({ domain: "movie", path: current, label: "Movies" });
    const rootB = await roots.create({ domain: "movie", path: archive, label: "Archive" });
    const profileId = await new RepresentationProfileRepository(db).create({
      name: "Movie HD",
      domain: "movie",
      slots: [
        {
          key: "hd",
          label: "HD",
          qualityProfileId: null,
          rootFolderId: rootB,
          clientTag: null,
          required: true,
        },
      ],
    });
    const adultPath = runtime.workbench.roots().find((root) => root.id === "library:adult")!.path;
    mkdirSync(adultPath, { recursive: true });
    const adultRoot = await roots.create({ domain: "movie", path: adultPath, label: "Adult" });
    const source = path.join(current, "before.mkv");
    writeFileSync(source, "synthetic HTTP root move");
    const identity = await statIdentity(source);
    const fileId = randomUUID();
    const movies = new MovieRepository(db);
    const movieId = await movies.create({ title: "HTTP Move", year: 2026 });
    await db
      .updateTable("movies")
      .set({ representation_profile_id: profileId })
      .where("identity_id", "=", movieId)
      .execute();
    const edition = await db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", movieId)
      .executeTakeFirstOrThrow();
    await db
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
    const reps = new MovieRepresentationRepository(db);
    const repId = await reps.ensureSlot({
      editionId: edition.id,
      slotKey: "hd",
      rootFolderId: rootA,
    });
    await reps.attachFile(repId, fileId);
    await db
      .insertInto("app_settings")
      .values({
        key: "naming.movieFile",
        value: "{MovieTitle} ({Year}) - {Quality}",
        updated_at: nowIso(),
      })
      .execute();
    const resourceRef = `movie:${movieId}`;
    const query = (route: string, target: string, extra = "") =>
      `/api/v1/library/${route}?resourceRef=${resourceRef}&targetRootFolderId=${target}${extra}`;

    const adult = await app.inject({
      method: "GET",
      url: query("root-move-preview", adultRoot),
      headers: { cookie: admin },
    });
    expect(adult.statusCode, adult.body).toBe(409);

    const preview = await app.inject({
      method: "GET",
      url: query("root-move-preview", rootB),
      headers: { cookie: admin },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json().targetRoot).toMatchObject({ id: rootB, label: "Archive" });
    expect(preview.json().rows[0]).toMatchObject({ fileAssetId: fileId, status: "ready" });
    const review = await app.inject({
      method: "GET",
      url: query("root-move-review", rootB, `&fileAssetId=${fileId}`),
      headers: { cookie: admin },
    });
    expect(review.statusCode, review.body).toBe(200);
    const approved = review.json();
    const payload = {
      resourceRef,
      targetRootFolderId: rootB,
      files: [{ fileAssetId: fileId, token: approved.token }],
    };
    const apply = { method: "POST" as const, url: "/api/v1/library/root-move-apply", payload };
    expect((await app.inject(apply)).statusCode).toBe(401);
    expect((await app.inject({ ...apply, headers: { cookie: viewer } })).statusCode).toBe(403);
    expect(
      (
        await app.inject({
          ...apply,
          headers: { cookie: admin },
          payload: { ...payload, resourceRef: "adult-scene:00000000-0000-0000-0000-000000000000" },
        })
      ).statusCode
    ).toBe(400);
    await runtime.mode.setObserve(true);
    const denied = await app.inject({ ...apply, headers: { cookie: admin } });
    expect(denied.statusCode, denied.body).toBe(503);
    await runtime.mode.setObserve(false);
    expect(await db.selectFrom("rename_operations").selectAll().execute()).toEqual([]);
    expect(
      await db.selectFrom("jobs").select("id").where("type", "=", "library.rename").execute()
    ).toEqual([]);
    expect(existsSync(source)).toBe(true);

    const accepted = await app.inject({ ...apply, headers: { cookie: admin } });
    expect(accepted.statusCode, accepted.body).toBe(202);
    const { queued } = accepted.json();
    expect(queued).toHaveLength(1);
    await runtime.engine.start();
    await expect
      .poll(
        async () =>
          (
            await db
              .selectFrom("jobs")
              .select("status")
              .where("id", "=", queued[0].jobId)
              .executeTakeFirstOrThrow()
          ).status,
        { timeout: 15000 }
      )
      .toBe("succeeded");
    expect(existsSync(source)).toBe(false);
    const target = approved.files[0].targetPath as string;
    expect(isWithin(archive, path.resolve(target))).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("synthetic HTTP root move");
    expect(
      (
        await db
          .selectFrom("movie_representations")
          .select("root_folder_id")
          .where("id", "=", repId)
          .executeTakeFirstOrThrow()
      ).root_folder_id
    ).toBe(rootB);
    const operations = await app.inject({
      method: "GET",
      url: `/api/v1/library/rename-operations?resourceRef=${resourceRef}`,
      headers: { cookie: admin },
    });
    expect(operations.json().operations[0]).toMatchObject({
      status: "completed",
      rootMove: { targetRootFolderId: rootB },
    });

    const policyUrl = `/api/v1/library/root-move-policy?resourceRef=${resourceRef}`;
    const policy = await app.inject({ method: "GET", url: policyUrl, headers: { cookie: admin } });
    expect(policy.statusCode, policy.body).toBe(200);
    expect(policy.json().slots[0]).toMatchObject({
      key: "hd",
      revision: 0,
      source: "profile",
      inheritedRootFolderId: rootB,
      pending: false,
    });
    const override = { slotKey: "hd", rootFolderId: rootB, expectedRevision: 0 };
    const policyPreview = await app.inject({
      method: "GET",
      url: query(
        "root-move-preview",
        rootB,
        `&override=${encodeURIComponent(JSON.stringify(override))}`
      ),
      headers: { cookie: admin },
    });
    expect(policyPreview.statusCode, policyPreview.body).toBe(200);
    expect(policyPreview.json()).toMatchObject({ override, policyOnly: true });
    expect(policyPreview.json().override).toEqual(override);
    expect(policyPreview.body).not.toContain("pendingMoveToken");
    const policyPayload = { resourceRef, targetRootFolderId: rootB, files: [], override };
    const policyApply = {
      method: "POST" as const,
      url: "/api/v1/library/root-move-apply",
      payload: policyPayload,
    };
    expect((await app.inject({ ...policyApply, headers: { cookie: viewer } })).statusCode).toBe(
      403
    );
    await runtime.mode.setObserve(true);
    expect((await app.inject({ ...policyApply, headers: { cookie: admin } })).statusCode).toBe(503);
    expect(
      await db.selectFrom("movie_representation_root_overrides").selectAll().execute()
    ).toEqual([]);
    await runtime.mode.setObserve(false);
    const originalPreview = RenamePreviewService.prototype.rootMovePreview;
    const previewSpy = vi.spyOn(RenamePreviewService.prototype, "rootMovePreview");
    let previewCalls = 0;
    previewSpy.mockImplementation(async function (this: RenamePreviewService, ...args) {
      const result = await originalPreview.apply(this, args);
      if (++previewCalls === 1) await runtime.mode.setObserve(true);
      return result;
    });
    try {
      const changedAuthority = await app.inject({ ...policyApply, headers: { cookie: admin } });
      expect(changedAuthority.statusCode, changedAuthority.body).toBe(503);
      expect(await db.selectFrom("movie_representation_root_overrides").selectAll().execute()).toEqual([]);
    } finally {
      previewSpy.mockRestore();
      await runtime.mode.setObserve(false);
    }
    const beforeOperations = await db.selectFrom("file_operations").selectAll().execute();
    const selected = await app.inject({ ...policyApply, headers: { cookie: admin } });
    expect(selected.statusCode, selected.body).toBe(202);
    expect(selected.json()).toEqual({ queued: [] });
    expect(
      (await app.inject({ method: "GET", url: policyUrl, headers: { cookie: admin } })).json()
        .slots[0]
    ).toMatchObject({ revision: 2, source: "item", overrideRootFolderId: rootB, pending: false });
    expect((await app.inject({ ...policyApply, headers: { cookie: admin } })).statusCode).toBe(409);
    const cleared = await app.inject({
      ...policyApply,
      headers: { cookie: admin },
      payload: {
        ...policyPayload,
        override: { ...override, rootFolderId: null, expectedRevision: 2 },
      },
    });
    expect(cleared.statusCode, cleared.body).toBe(202);
    expect(
      (await app.inject({ method: "GET", url: policyUrl, headers: { cookie: admin } })).json()
        .slots[0]
    ).toMatchObject({ revision: 4, source: "profile", overrideRootFolderId: null, pending: false });
    expect(await db.selectFrom("file_operations").selectAll().execute()).toEqual(beforeOperations);
    expect(readFileSync(target, "utf8")).toBe("synthetic HTTP root move");
    const emptyLegacy = await app.inject({
      ...policyApply,
      headers: { cookie: admin },
      payload: { resourceRef, targetRootFolderId: rootB, files: [] },
    });
    expect(emptyLegacy.statusCode).toBe(400);
    const forgedEvidence = await app.inject({
      method: "GET",
      url: query(
        "root-move-preview",
        rootB,
        `&override=${encodeURIComponent(JSON.stringify({ ...override, pendingMoveToken: "a".repeat(64) }))}`
      ),
      headers: { cookie: admin },
    });
    expect(forgedEvidence.statusCode).toBe(400);
  } finally {
    await runtime.stop();
    await app.close();
    await ctx.cleanup();
    if (!isWithin(tmpdir(), dir) || !path.basename(dir).startsWith("mediarr-root-move-routes-"))
      throw new Error("Unsafe fixture cleanup");
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
