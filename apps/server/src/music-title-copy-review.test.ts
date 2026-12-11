import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile, link } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { Db } from "@mediarr/database";
import { loadConfig } from "@mediarr/config";
import { FileAssetRepository, MusicRepository } from "@mediarr/domain";
import { EventLog } from "@mediarr/jobs";
import {
  captureTargetContainment,
  hasActiveStagedDerivationClaim,
  ImportExecutor,
  partialPathFor,
  planImport,
  sourceContentSnapshot,
  StagedDerivationJournal,
  statIdentity,
} from "@mediarr/storage";
import { copyToPartial } from "../../../packages/storage/src/fsops.js";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import {
  musicTitleCopyBindingsSchema,
  readMusicTitleCopyCandidate,
} from "./services/musicTitleCopy.js";
import { hasCompetingTitleCopyMutation } from "./services/musicTitleCopyExecution.js";
import { mp3Fixture } from "../../../packages/storage/src/mp3-preservation.fixture.js";

// Structural route/database reproductions only. No platform spoofing or native codec assertion.
describe("Music title-copy recovery review conflicts", () => {
  let ctx: TestDbContext;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let runtime: ReturnType<typeof createRuntime>;
  let dir: string, root: string, source: string;
  let albumId: string, editionId: string, trackId: string, fileId: string, actorUserId: string;
  let headers: { cookie: string };
  const token = "a".repeat(64),
    derivationId = `flac-title-${token}`;
  const recover = () =>
    app.inject({
      method: "POST",
      url: `/api/v1/music/albums/${albumId}/editions/${editionId}/tracks/${trackId}/files/${fileId}/title-copy/recover`,
      headers,
      payload: { derivationId },
    });

  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    dir = await mkdtemp(path.join(tmpdir(), "mediarr-title-copy-review-"));
    root = path.join(dir, "music");
    await mkdir(root);
    source = path.join(root, "original.flac");
    await writeFile(source, "fLaC structural fixture, not native codec evidence");
    const loaded = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: dir,
      MEDIARR_LOG_LEVEL: "fatal",
    });
    const config = { ...loaded, mediaRoots: { ...loaded.mediaRoots, music: root } };
    runtime = createRuntime(db, { dataDir: dir, appConfig: config });
    app = await buildApp({
      config,
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(dir, "no-web"),
    });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: {
        username: "admin",
        password: "title-copy-review-fixture-password",
      },
    });
    expect(setup.statusCode, setup.body).toBe(200);
    headers = {
      cookie: `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`,
    };
    actorUserId = (await app.inject({ url: "/api/v1/auth/session", headers })).json().user.id;
    await runtime.mode.setObserve(false);
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Review fixture artist" });
    ({ albumId } = await music.addAlbum(artist, { title: "Review fixture album", tracks: [] }));
    editionId = (await music.defaultEditionId(albumId))!;
    await music.addTracks(editionId, [
      { disc: 1, track: 1, title: "Reviewed title", durationSeconds: 10 },
    ]);
    trackId = (
      await db
        .selectFrom("tracks")
        .select("id")
        .where("album_edition_id", "=", editionId)
        .executeTakeFirstOrThrow()
    ).id;
    fileId = (
      await new FileAssetRepository(db).upsertByPath({
        path: source,
        ...(await statIdentity(source)),
      })
    ).id;
    await music.mapFileToTracks(fileId, [trackId]);
  });

  afterEach(async () => {
    await app?.close();
    await runtime?.stop();
    await ctx?.cleanup();
    if (
      dir &&
      path.dirname(dir) === path.resolve(tmpdir()) &&
      path.basename(dir).startsWith("mediarr-title-copy-review-")
    )
      await rm(dir, { recursive: true, force: true });
  });

  async function materialize(
    admission?: (transaction: Db, ownCopyPlanId: string) => Promise<void>,
    tags: boolean | "mp3-tags" = false
  ) {
    const db = ctx.handle.db;
    if (tags === "mp3-tags") {
      source = source.replace(/\.flac$/, ".mp3");
      await writeFile(source, await mp3Fixture(), { flag: "wx" });
      await db.updateTable("file_assets").set({ path: source }).where("id", "=", fileId).execute();
      await new FileAssetRepository(db).upsertByPath({
        path: source,
        ...(await statIdentity(source)),
      });
    }
    const snapshot = await sourceContentSnapshot(source);
    const extension = tags === "mp3-tags" ? ".mp3" : ".flac";
    const stagePath = path.join(root, `.mediarr-${derivationId}${extension}`),
      targetPath = path.join(root, `corrected${extension}`);
    const bindings = musicTitleCopyBindingsSchema.parse({
      version: 1,
      request: {
        version: 1,
        ...(tags ? { mode: tags === "mp3-tags" ? "mp3-tags" : "tags" } : {}),
        albumId,
        editionId,
        trackId,
        fileId,
        actorUserId,
        expectedRevision: "b".repeat(64),
        token,
      },
      containment: await Promise.all(
        [source, stagePath, partialPathFor(stagePath), targetPath].map((file) =>
          captureTargetContainment(root, file)
        )
      ),
    });
    const plan = await planImport({
      probeCapabilities: false,
      files: [{ sourcePath: source, targetPath: stagePath, sourceContentSha256: snapshot.sha256 }],
      preserveSource: true,
      policy: { preferHardlink: false, allowReflink: false, allowMove: false },
    });
    plan.captureTargetIdentity = true;
    const journal = new StagedDerivationJournal(db, {
      guardWrite: async (trx) => admission?.(trx, plan.id),
    });
    const executor = new ImportExecutor(db, {
      dialect: "sqlite",
      authorizeWrite: testWriteAuthorizer(),
    });
    await executor.createPlan(plan, (trx) =>
      journal.materialize(trx, {
        id: derivationId,
        kind: tags === "mp3-tags" ? "mp3_tags" : tags ? "flac_tags" : "flac_title",
        resourceRef: `album:${albumId}`,
        requestKey: derivationId,
        sourceFileAssetId: fileId,
        copyPlanId: plan.id,
        copyPlan: plan,
        stagePath,
        targetPath,
        intent: {
          ...(tags
            ? {
                version: tags === "mp3-tags" ? 3 : 2,
                ...(tags === "mp3-tags" ? { codec: "mp3" } : {}),
                tags: {
                  title: "Reviewed title",
                  album: "Review fixture album",
                  discNumber: 1,
                  trackNumber: 1,
                },
              }
            : { version: 1, title: "Reviewed title" }),
          source: {
            sha256: snapshot.sha256,
            mtimeNs: snapshot.mtimeNs,
            ctimeNs: snapshot.ctimeNs,
            identity: snapshot.identity,
          },
        },
        bindings,
      })
    );
    await db
      .updateTable("staged_derivations")
      .set({ phase: "needs_review" })
      .where("id", "=", derivationId)
      .execute();
    return bindings;
  }

  async function assertRefusalWithoutMutation() {
    const db = ctx.handle.db;
    const assets = await db.selectFrom("file_assets").selectAll().execute();
    const jobs = await db.selectFrom("jobs").selectAll().execute();
    const derivations = await db.selectFrom("staged_derivations").selectAll().execute();
    const original = await readFile(source);
    const response = await recover();
    expect(await db.selectFrom("file_assets").selectAll().execute()).toEqual(assets);
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual(jobs);
    expect(await db.selectFrom("staged_derivations").selectAll().execute()).toEqual(derivations);
    expect(await readFile(source)).toEqual(original);
    expect(response.statusCode, response.body).toBe(409);
  }

  it("returns a review conflict for a missing persisted derivation", async () => {
    await assertRefusalWithoutMutation();
  });

  it("reviews an unplaced interruption after reload without paths, probes or mutations", async () => {
    await materialize();
    const db = ctx.handle.db;
    const url = `/api/v1/music/albums/${albumId}/editions/${editionId}/tracks/${trackId}/files`;
    const files = await app.inject({ url, headers });
    expect(files.statusCode).toBe(200);
    const revision = files.json().files[0].revision;
    const before = await db.selectFrom("staged_derivations").selectAll().execute();
    const response = await app.inject({
      url: `${url}/${fileId}/title-copy/retire?derivationId=${derivationId}&expectedRevision=${revision}`,
      headers,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      albumId,
      editionId,
      trackId,
      fileId,
      derivationId,
      expectedRevision: revision,
      revision: 0,
      status: "ready",
      originalRetained: true,
      retainsWorkingCopy: false,
    });
    expect(response.body).not.toContain(root);
    expect(response.body).not.toContain(source);
    expect(await db.selectFrom("staged_derivations").selectAll().execute()).toEqual(before);
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    expect(files.json().files[0].titleCopy).toMatchObject({ canRetire: true, revision: 0 });
  });

  it("returns a review conflict for incomplete retirement journal evidence without mutation", async () => {
    await materialize();
    const db = ctx.handle.db;
    const base = `/api/v1/music/albums/${albumId}/editions/${editionId}/tracks/${trackId}/files`;
    const revision = (await app.inject({ url: base, headers })).json().files[0].revision;
    const row = await db
      .selectFrom("staged_derivations")
      .selectAll()
      .where("id", "=", derivationId)
      .executeTakeFirstOrThrow();
    await db
      .updateTable("import_plans")
      .set({ op_count: 0 })
      .where("id", "=", row.copy_plan_id)
      .execute();
    const original = await readFile(source);
    const response = await app.inject({
      url: `${base}/${fileId}/title-copy/retire?derivationId=${derivationId}&expectedRevision=${revision}`,
      headers,
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.body).not.toContain(source);
    expect(
      await db
        .selectFrom("staged_derivations")
        .selectAll()
        .where("id", "=", derivationId)
        .executeTakeFirstOrThrow()
    ).toEqual(row);
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    expect(await readFile(source)).toEqual(original);
  });
  it("retires an untouched journal through the real job engine without native replay", async () => {
    await materialize();
    const db = ctx.handle.db;
    const base = `/api/v1/music/albums/${albumId}/editions/${editionId}/tracks/${trackId}/files`;
    const assets = await db.selectFrom("file_assets").selectAll().execute();
    const mappings = await db.selectFrom("track_file_mappings").selectAll().execute();
    const original = await readFile(source);
    const revision = (await app.inject({ url: base, headers })).json().files[0].revision;
    const reviewed = await app.inject({
      url: `${base}/${fileId}/title-copy/retire?derivationId=${derivationId}&expectedRevision=${revision}`,
      headers,
    });
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const preview = reviewed.json();
    const response = await app.inject({
      method: "POST",
      url: `${base}/${fileId}/title-copy/retire`,
      headers,
      payload: {
        expectedRevision: revision,
        derivationId,
        revision: preview.revision,
        token: preview.token,
      },
    });
    expect(response.statusCode, response.body).toBe(202);
    const jobId = response.json().jobId;
    await runtime.engine.start();
    await vi.waitFor(
      async () => expect((await runtime.engine.get(jobId))?.status).toBe("succeeded"),
      { timeout: 15000, interval: 20 }
    );
    await runtime.engine.stop();
    expect(await db.selectFrom("file_assets").selectAll().execute()).toEqual(assets);
    expect(await db.selectFrom("track_file_mappings").selectAll().execute()).toEqual(mappings);
    expect(await readFile(source)).toEqual(original);
    expect(
      (
        await db
          .selectFrom("staged_derivations")
          .selectAll()
          .where("id", "=", derivationId)
          .executeTakeFirstOrThrow()
      ).phase
    ).toBe("cancelled");
    expect(
      await hasActiveStagedDerivationClaim(db, {
        fileAssetId: fileId,
        path: source,
        identity: await statIdentity(source),
      })
    ).toBe(false);
    expect(
      await db
        .selectFrom("events")
        .selectAll()
        .where("type", "=", "music.title-copy-retired")
        .execute()
    ).toHaveLength(1);
    expect((await app.inject({ url: base, headers })).json().files[0].titleCopy).toMatchObject({
      status: "cancelled",
      canRetire: false,
    });
  });
  it("returns a review conflict for malformed durable recovery JSON", async () => {
    await materialize();
    await ctx.handle.db
      .updateTable("staged_derivations")
      .set({ intent: "{" })
      .where("id", "=", derivationId)
      .execute();
    await assertRefusalWithoutMutation();
  });

  async function retireRequest() {
    const base = `/api/v1/music/albums/${albumId}/editions/${editionId}/tracks/${trackId}/files`;
    const revision = (await app.inject({ url: base, headers })).json().files[0].revision;
    const response = await app.inject({
      url: `${base}/${fileId}/title-copy/retire?derivationId=${derivationId}&expectedRevision=${revision}`,
      headers,
    });
    expect(response.statusCode, response.body).toBe(200);
    const preview = response.json();
    return {
      base,
      preview,
      post: () =>
        app.inject({
          method: "POST",
          url: `${base}/${fileId}/title-copy/retire`,
          headers,
          payload: {
            derivationId,
            expectedRevision: revision,
            revision: preview.revision,
            token: preview.token,
          },
        }),
    };
  }
  async function runRetirement(id: string, status: "succeeded" | "failed") {
    await runtime.engine.start();
    try {
      await vi.waitFor(
        async () => {
          const job = await runtime.engine.get(id);
          expect(job?.status, JSON.stringify(job)).toBe(status);
        },
        { timeout: 15000, interval: 20 }
      );
    } finally {
      await runtime.engine.stop();
    }
  }
  async function ownedPartial(tags: boolean | "mp3-tags" = false) {
    await materialize(undefined, tags);
    const db = ctx.handle.db;
    const journal = new StagedDerivationJournal(db, { guardWrite: async () => {} });
    await db
      .updateTable("staged_derivations")
      .set({ phase: "planned" })
      .where("id", "=", derivationId)
      .execute();
    const owner = {
      jobId: randomUUID(),
      owner: "retirement-fixture",
      token: randomUUID(),
      generation: 1,
    };
    let row = await journal.claimCopy(derivationId, 0, owner);
    await copyToPartial(source, row.stage_path, {
      onCreated: async (identity) => {
        row = await journal.recordCreated(derivationId, row.revision, owner, identity);
      },
    });
    await journal.retainForReview(derivationId, row.revision, owner, "Interrupted fixture");
    return { partial: partialPathFor(row.stage_path), owner, journal };
  }

  it.each([false, true, "mp3-tags"] as const)(
    "retains the real owned partial (%s), releases only the original, and preserves history after job pruning",
    async (tags) => {
      const { partial, owner, journal } = await ownedPartial(tags);
      const db = ctx.handle.db;
      const original = await readFile(source),
        privateBytes = await readFile(partial);
      const { preview, post, base } = await retireRequest();
      expect(preview).toMatchObject({ status: "ready", retainsWorkingCopy: true });
      const queued = await post();
      expect(queued.statusCode, queued.body).toBe(202);
      await runRetirement(queued.json().jobId, "succeeded");
      expect(await readFile(source)).toEqual(original);
      expect(await readFile(partial)).toEqual(privateBytes);
      expect(
        await hasActiveStagedDerivationClaim(db, {
          fileAssetId: fileId,
          path: source,
          identity: await statIdentity(source),
        })
      ).toBe(false);
      expect(
        await hasActiveStagedDerivationClaim(db, {
          path: partial,
          identity: await statIdentity(partial),
        })
      ).toBe(true);
      await expect(
        journal.recordCreated(derivationId, preview.revision, owner, await statIdentity(partial))
      ).rejects.toThrow();
      await db.deleteFrom("jobs").where("id", "=", queued.json().jobId).execute();
      expect((await app.inject({ url: base, headers })).json().files[0].titleCopy).toMatchObject({
        ...(tags ? { mode: tags === "mp3-tags" ? "mp3-tags" : "tags" } : {}),
        status: "cancelled",
        retired: true,
        canRetire: false,
        retainedBytes: privateBytes.length,
      });
      const event = (
        await db
          .selectFrom("events")
          .select("payload")
          .where("type", "=", "music.title-copy-retired")
          .executeTakeFirstOrThrow()
      ).payload;
      expect(event).not.toContain(root);
      expect(JSON.parse(event)).toMatchObject({
        originalRetained: true,
        workingCopyRetained: true,
        retainedBytes: privateBytes.length,
      });
    }
  );
  it.each(["unknown partial", "occupied final", "changed original", "hardlinked partial"] as const)(
    "refuses %s in the worker without releasing claims or changing any file",
    async (kind) => {
      const partial =
        kind === "hardlinked partial"
          ? (await ownedPartial()).partial
          : (await materialize(), partialPathFor(path.join(root, `.mediarr-${derivationId}.flac`)));
      const db = ctx.handle.db;
      const { post } = await retireRequest();
      const queued = await post();
      expect(queued.statusCode, queued.body).toBe(202);
      if (kind === "unknown partial") await writeFile(partial, "foreign object");
      if (kind === "occupied final")
        await writeFile(path.join(root, "corrected.flac"), "foreign final");
      if (kind === "changed original") await writeFile(source, "changed bytes");
      if (kind === "hardlinked partial") await link(partial, path.join(root, "alias.flac"));
      const bytes = await readFile(source);
      const row = await db
        .selectFrom("staged_derivations")
        .selectAll()
        .where("id", "=", derivationId)
        .executeTakeFirstOrThrow();
      await runRetirement(queued.json().jobId, "failed");
      expect(await readFile(source)).toEqual(bytes);
      expect(
        await db
          .selectFrom("staged_derivations")
          .selectAll()
          .where("id", "=", derivationId)
          .executeTakeFirstOrThrow()
      ).toEqual(row);
      expect(await db.selectFrom("staged_derivation_artifact_holds").selectAll().execute()).toEqual(
        []
      );
      expect(
        await db
          .selectFrom("events")
          .select("id")
          .where("type", "=", "music.title-copy-retired")
          .execute()
      ).toEqual([]);
    }
  );
  it("reuses only an exact active retirement and refuses a stale review", async () => {
    await materialize();
    const { post, preview, base } = await retireRequest();
    const first = await post(),
      second = await post();
    expect(first.statusCode, first.body).toBe(202);
    expect(second.statusCode, second.body).toBe(202);
    expect(second.json()).toMatchObject({ jobId: first.json().jobId, disposition: "reused" });
    const stale = await app.inject({
      method: "POST",
      url: `${base}/${fileId}/title-copy/retire`,
      headers,
      payload: {
        derivationId,
        expectedRevision: preview.expectedRevision,
        revision: preview.revision + 1,
        token: preview.token,
      },
    });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(await ctx.handle.db.selectFrom("jobs").select("id").execute()).toHaveLength(1);
  });
  it("refuses a formerly reviewed retirement after Observe is enabled", async () => {
    await materialize();
    const { post } = await retireRequest();
    await runtime.mode.setObserve(true);
    const result = await post();
    expect([409, 503]).toContain(result.statusCode);
    expect(await ctx.handle.db.selectFrom("jobs").select("id").execute()).toEqual([]);
    expect((await retireRequest()).preview).toMatchObject({ status: "held", token: null });
  });
  it("allocates a distinct next-attempt identity without rewriting the original or retired intent", async () => {
    await materialize();
    const db = ctx.handle.db;
    const scope = { albumId, editionId, trackId, fileId, actorUserId };
    const before = await readMusicTitleCopyCandidate(db, runtime, scope, derivationId);
    const intent = (
      await db
        .selectFrom("staged_derivations")
        .select("intent")
        .where("id", "=", derivationId)
        .executeTakeFirstOrThrow()
    ).intent;
    const original = await db
      .selectFrom("file_assets")
      .selectAll()
      .where("id", "=", fileId)
      .executeTakeFirstOrThrow();
    const queued = await (await retireRequest()).post();
    expect(queued.statusCode, queued.body).toBe(202);
    await runRetirement(queued.json().jobId, "succeeded");
    const after = await readMusicTitleCopyCandidate(db, runtime, scope);
    expect(after.token).not.toBe(before.token);
    expect(after.derivationId).not.toBe(derivationId);
    expect(after.token).toBe((await readMusicTitleCopyCandidate(db, runtime, scope)).token);
    expect(
      await db
        .selectFrom("file_assets")
        .selectAll()
        .where("id", "=", fileId)
        .executeTakeFirstOrThrow()
    ).toEqual(original);
    expect(
      (
        await db
          .selectFrom("staged_derivations")
          .select("intent")
          .where("id", "=", derivationId)
          .executeTakeFirstOrThrow()
      ).intent
    ).toBe(intent);
  });
  it("does not accept another terminal job as evidence that the original copy stopped", async () => {
    const { owner } = await ownedPartial();
    const db = ctx.handle.db;
    const { JobEngine } = await import("@mediarr/jobs");
    const id = await new JobEngine(db).enqueue(
      "music.audio-analyze",
      { foreign: true },
      { resourceRef: `album:${albumId}` }
    );
    await db
      .updateTable("jobs")
      .set({ id: owner.jobId, status: "failed" })
      .where("id", "=", id)
      .execute();
    expect((await retireRequest()).preview).toMatchObject({ status: "held", token: null });
  });
  it("rolls back retirement, holds, journal invalidation and History if the original changes at final commit", async () => {
    await materialize();
    const db = ctx.handle.db;
    const row = await db
      .selectFrom("staged_derivations")
      .selectAll()
      .where("id", "=", derivationId)
      .executeTakeFirstOrThrow();
    const plans = await db.selectFrom("import_plans").selectAll().execute();
    const queued = await (await retireRequest()).post();
    expect(queued.statusCode, queued.body).toBe(202);
    const append = EventLog.prototype.append;
    const hook = vi.spyOn(EventLog.prototype, "append").mockImplementation(async function (
      this: EventLog,
      type,
      options
    ) {
      const event = await append.call(this, type, options);
      if (type === "music.title-copy-retired")
        await writeFile(source, "Changed by the external fixture at final audit");
      return event;
    });
    try {
      await runRetirement(queued.json().jobId, "failed");
    } finally {
      hook.mockRestore();
    }
    expect(
      await db
        .selectFrom("staged_derivations")
        .selectAll()
        .where("id", "=", derivationId)
        .executeTakeFirstOrThrow()
    ).toEqual(row);
    expect(await db.selectFrom("import_plans").selectAll().execute()).toEqual(plans);
    expect(await db.selectFrom("staged_derivation_artifact_holds").selectAll().execute()).toEqual(
      []
    );
    expect(
      await db
        .selectFrom("events")
        .select("id")
        .where("type", "=", "music.title-copy-retired")
        .execute()
    ).toEqual([]);
    expect(await readFile(source, "utf8")).toBe("Changed by the external fixture at final audit");
  });
  it("returns a review conflict for incomplete persisted containment bindings", async () => {
    const bindings = await materialize();
    const row = await ctx.handle.db
      .selectFrom("staged_derivations")
      .select("intent")
      .where("id", "=", derivationId)
      .executeTakeFirstOrThrow();
    await ctx.handle.db
      .updateTable("staged_derivations")
      .set({
        intent: JSON.stringify({
          ...JSON.parse(row.intent),
          bindings: { ...bindings, containment: bindings.containment.slice(0, 3) },
        }),
      })
      .where("id", "=", derivationId)
      .execute();
    await assertRefusalWithoutMutation();
  });
  it("refuses a persisted recovery request bound to another actor before native execution", async () => {
    const bindings = await materialize();
    const row = await ctx.handle.db
      .selectFrom("staged_derivations")
      .select("intent")
      .where("id", "=", derivationId)
      .executeTakeFirstOrThrow();
    await ctx.handle.db
      .updateTable("staged_derivations")
      .set({
        intent: JSON.stringify({
          ...JSON.parse(row.intent),
          bindings: { ...bindings, request: { ...bindings.request, actorUserId: randomUUID() } },
        }),
      })
      .where("id", "=", derivationId)
      .execute();
    await assertRefusalWithoutMutation();
  });
  it("holds a pre-existing destructive move with a lexical alias of the original", async () => {
    const db = ctx.handle.db;
    const original = await readFile(source);
    const identity = await statIdentity(source);
    const alias = `${root}${path.sep}.${path.sep}original.flac`;
    expect(alias).not.toBe(source);
    expect(path.resolve(alias)).toBe(source);
    expect(await statIdentity(alias)).toEqual(identity);
    const target = path.join(dir, "moved-original.flac");
    const plan = await planImport({
      probeCapabilities: false,
      files: [{ sourcePath: alias, targetPath: target }],
      preserveSource: false,
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
    });
    expect(plan.files[0]!.strategy).toBe("move");
    const executor = new ImportExecutor(db, {
      dialect: "sqlite",
      authorizeWrite: testWriteAuthorizer(),
    });
    await executor.createPlan(plan);
    const operation = await db
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", plan.id)
      .where("kind", "=", "place")
      .executeTakeFirstOrThrow();
    expect(JSON.parse(operation.expected)).toMatchObject({
      sourceDevice: identity.deviceId,
      sourceInode: identity.inode,
      placeMode: "rename-source",
    });
    const stagePath = path.join(root, `.mediarr-${derivationId}.flac`);
    const paths = [source, stagePath, partialPathFor(stagePath), path.join(root, "corrected.flac")];
    // The legacy path-only predicate missed this alias; the current helper must hold it.
    const competing = await db
      .selectFrom("file_operations as o")
      .innerJoin("import_plans as p", "p.id", "o.plan_id")
      .select("o.id")
      .where("p.status", "in", ["planned", "executing"])
      .where("o.state", "in", ["pending", "in_progress"])
      .where("o.kind", "in", ["recycle", "unlink", "place"])
      .where((eb) => eb.or([eb("o.source_path", "in", paths), eb("o.target_path", "in", paths)]))
      .execute();
    expect(competing).toEqual([]);
    expect(await hasCompetingTitleCopyMutation(db, paths, identity, [])).toBe(true);
    await materialize();
    expect(await hasActiveStagedDerivationClaim(db, { path: alias, identity })).toBe(true);
    const report = await executor.execute(plan.id);
    const remaining = await readFile(source).catch(() => null);
    const moved = await readFile(target).catch(() => null);
    expect({ status: report.status, original: remaining, moved }).toEqual({
      status: "needs_review",
      original,
      moved: null,
    });
  });

  it("preserves the original when a claim commits after the generic executor's last claim read", async () => {
    const db = ctx.handle.db;
    const original = await readFile(source),
      identity = await statIdentity(source);
    const alias = `${root}${path.sep}.${path.sep}original.flac`;
    const target = path.join(dir, "late-moved-original.flac");
    const plan = await planImport({
      probeCapabilities: false,
      files: [{ sourcePath: alias, targetPath: target }],
      preserveSource: false,
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
    });
    expect(plan.files[0]!.strategy).toBe("move");
    let admitted = false;
    const executor = new ImportExecutor(db, {
      dialect: "sqlite",
      authorizeWrite: testWriteAuthorizer(),
      beforeMoveRename: async () => {
        const step = await db
          .selectFrom("file_operations")
          .select("state")
          .where("plan_id", "=", plan.id)
          .where("kind", "=", "place")
          .executeTakeFirstOrThrow();
        expect(step.state).toBe("in_progress");
        expect(await hasActiveStagedDerivationClaim(db, { path: alias, identity })).toBe(false);
        await materialize(async (trx, ownCopyPlanId) => {
          const stage = path.join(root, `.mediarr-${derivationId}.flac`);
          const paths = [source, stage, partialPathFor(stage), path.join(root, "corrected.flac")];
          // Deliberately inject the legacy admission bypass after destructive intent commits.
          // Current worker admission would refuse; this tests the executor's final FS fence.
          const competing = await trx
            .selectFrom("file_operations as o")
            .innerJoin("import_plans as p", "p.id", "o.plan_id")
            .select("o.id")
            .where("p.status", "in", ["planned", "executing"])
            .where("o.state", "in", ["pending", "in_progress"])
            .where("o.kind", "in", ["recycle", "unlink", "place"])
            .where("o.plan_id", "!=", ownCopyPlanId)
            .where((eb) =>
              eb.or([eb("o.source_path", "in", paths), eb("o.target_path", "in", paths)])
            )
            .execute();
          expect(competing).toEqual([]);
          expect(await hasCompetingTitleCopyMutation(trx, paths, identity, [ownCopyPlanId])).toBe(
            true
          );
        });
        admitted = true;
        expect(await hasActiveStagedDerivationClaim(db, { path: alias, identity })).toBe(true);
      },
    });
    await executor.createPlan(plan);
    const report = await executor.execute(plan.id);
    expect(admitted).toBe(true);
    expect({
      status: report.status,
      original: await readFile(source).catch(() => null),
      moved: await readFile(target).catch(() => null),
    }).toEqual({ status: "needs_review", original, moved: null });
  });

  it("refuses actual identity-aware materialization after destructive intent commits", async () => {
    const db = ctx.handle.db;
    const original = await readFile(source),
      identity = await statIdentity(source);
    const alias = `${root}${path.sep}.${path.sep}original.flac`;
    const target = path.join(dir, "admission-refused-original.flac");
    const plan = await planImport({
      probeCapabilities: false,
      files: [{ sourcePath: alias, targetPath: target }],
      preserveSource: false,
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
    });
    let refused = false;
    const executor = new ImportExecutor(db, {
      dialect: "sqlite",
      authorizeWrite: testWriteAuthorizer(),
      beforeMoveRename: async () => {
        await expect(
          materialize(async (trx, ownCopyPlanId) => {
            const stage = path.join(root, `.mediarr-${derivationId}.flac`);
            const paths = [source, stage, partialPathFor(stage), path.join(root, "corrected.flac")];
            if (await hasCompetingTitleCopyMutation(trx, paths, identity, [ownCopyPlanId]))
              throw new Error("Competing destructive intent holds materialization");
          })
        ).rejects.toThrow("Competing destructive intent holds materialization");
        expect(await db.selectFrom("staged_derivations").select("id").execute()).toEqual([]);
        refused = true;
      },
    });
    await executor.createPlan(plan);
    const report = await executor.execute(plan.id);
    expect(refused).toBe(true);
    expect(report.status).toBe("completed");
    expect(await readFile(source).catch(() => null)).toBeNull();
    expect(await readFile(target)).toEqual(original);
  });

  it("holds physical-only aliases and bounded corrupt expectations, excluding only own plans", async () => {
    const db = ctx.handle.db,
      identity = await statIdentity(source);
    const plan = await planImport({
      probeCapabilities: false,
      files: [{ sourcePath: source, targetPath: path.join(dir, "identity-target.flac") }],
      preserveSource: false,
      policy: { preferHardlink: false, allowReflink: false, allowMove: true },
    });
    await new ImportExecutor(db, {
      dialect: "sqlite",
      authorizeWrite: testWriteAuthorizer(),
    }).createPlan(plan);
    const step = await db
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", plan.id)
      .where("kind", "=", "place")
      .executeTakeFirstOrThrow();
    await db
      .updateTable("file_operations")
      .set({ source_path: path.join(dir, "physical-alias.flac") })
      .where("id", "=", step.id)
      .execute();
    expect(await hasCompetingTitleCopyMutation(db, [source], identity, [])).toBe(true);
    expect(await hasCompetingTitleCopyMutation(db, [source], identity, [plan.id])).toBe(false);
    expect(await hasCompetingTitleCopyMutation(db, [source], identity, [randomUUID()])).toBe(true);
    for (const expected of ["{", "{}", JSON.stringify({ padding: "x".repeat(64_001) })]) {
      await db.updateTable("file_operations").set({ expected }).where("id", "=", step.id).execute();
      expect(await hasCompetingTitleCopyMutation(db, [source], identity, [])).toBe(true);
    }
  });
});
