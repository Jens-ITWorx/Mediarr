import type { ImportCandidate } from "@mediarr/workbench";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  SeriesRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  MovieRepository,
  MovieRepresentationRepository,
} from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

describe("Workbench read review endpoints", () => {
  let dbCtx: TestDbContext;
  let runtime: Runtime;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let temp: string;
  let movieRoot: string;
  let sourcePath: string;
  let targetPath: string;
  let cookie: string;
  let movieId: string;
  let slotKey: string;
  let representationId: string;

  const measured = (
    status: "healthy" | "corrupt" | "unavailable" = "healthy"
  ): ImportCandidate => ({
    filePath: sourcePath,
    fileName: path.basename(sourcePath),
    ext: ".mkv",
    sizeBytes: Buffer.byteLength("synthetic measured source bytes"),
    integrity: {
      status,
      corruptionChecked: true,
      diagnostics: [],
      audioFingerprint: {
        status: "not_applicable",
        algorithm: "pcm-s16le-mono-16000-sha256",
        value: null,
        diagnostics: [],
      },
      checkedAt: nowIso(),
    },
    media: {
      container: "matroska",
      durationSeconds: 120,
      video: { codec: "h264", width: 1920, height: 1080, hdrFormats: [], bitDepth: 8 },
      audio: [],
      subtitles: [],
      bitrate: null,
      analyzedAt: nowIso(),
    },
    ownership: {
      classification: "unknown",
      owners: [],
      torrentOwned: false,
      mustPreserveSource: false,
      sameDeviceAsLibrary: true,
    },
    match: null,
    alternatives: [],
    status: "review",
    confidence: 0.2,
    reason: "unmatched title",
    importStrategy: "copy",
    destinationPreview: null,
    representationTarget: null,
  });
  const api = (url: string, auth = cookie) =>
    app.inject({
      method: "GET",
      url: `/api/v1${url}`,
      headers: auth ? { cookie: auth } : {},
    });
  const snapshot = async () => ({
    assets: await dbCtx.handle.db
      .selectFrom("file_assets")
      .select(({ fn }) => fn.countAll<number>().as("n"))
      .executeTakeFirstOrThrow(),
    profiles: await dbCtx.handle.db
      .selectFrom("movie_editions")
      .select(({ fn }) => fn.countAll<number>().as("n"))
      .executeTakeFirstOrThrow(),
    slots: await dbCtx.handle.db
      .selectFrom("movie_representations")
      .select(({ fn }) => fn.countAll<number>().as("n"))
      .executeTakeFirstOrThrow(),
    sourceBytes: readFileSync(sourcePath),
    targetBytes: readFileSync(targetPath),
  });

  beforeAll(async () => {
    temp = mkdtempSync(path.join(tmpdir(), "mediarr-workbench-target-review-"));
    movieRoot = path.join(temp, "movies");
    mkdirSync(movieRoot, { recursive: true });
    sourcePath = path.join(movieRoot, "incoming-source.mkv");
    writeFileSync(sourcePath, Buffer.from("synthetic measured source bytes"));

    dbCtx = await createSqliteTestDb();
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: temp,
      MEDIARR_LOG_LEVEL: "error",
    });
    runtime = createRuntime(dbCtx.handle.db, {
      dataDir: temp,
      pollMs: 10_000,
      libraryRoots: { movie: movieRoot, series: path.join(temp, "series") },
    });
    app = await buildApp({
      config,
      dbHandle: dbCtx.handle,
      runtime,
      webDistDir: path.join(temp, "no-web"),
    });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "review-fixture-password" },
    });
    expect(setup.statusCode).toBe(200);
    cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;

    movieId = await new MovieRepository(dbCtx.handle.db).create({
      title: "The Review Fixture",
      year: 2024,
    });
    const edition = await dbCtx.handle.db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", movieId)
      .where("is_default", "=", 1)
      .executeTakeFirstOrThrow();
    slotKey = "1080p";
    representationId = await new MovieRepresentationRepository(dbCtx.handle.db).ensureSlot({
      editionId: edition.id,
      slotKey,
      monitored: true,
    });
    const proposed = await api(
      `/workbench/movie-slot-target?movieId=${movieId}&slot=${slotKey}&sourcePath=${encodeURIComponent(sourcePath)}`
    );
    expect(proposed.statusCode, proposed.body).toBe(200);
    targetPath = proposed.json<{ targetPath: string }>().targetPath;
    mkdirSync(path.dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, Buffer.from("existing target bytes"));
    const st = await stat(targetPath, { bigint: true });
    const fileId = randomUUID();
    const now = nowIso();
    await dbCtx.handle.db
      .insertInto("file_assets")
      .values({
        id: fileId,
        path: targetPath,
        size_bytes: Number(st.size),
        mtime: st.mtime.toISOString(),
        media_info: JSON.stringify({ video: { width: 1920 } }),
        discovered_at: now,
        verified_at: now,
        missing_since: null,
        created_at: now,
        updated_at: now,
        device_id: st.dev.toString(),
        inode: st.ino.toString(),
        link_count: Number(st.nlink),
        quick_hash: null,
        import_quality: "HD",
        post_processing_until: null,
      })
      .execute();
    await dbCtx.handle.db
      .insertInto("movie_representation_files")
      .values({ representation_id: representationId, file_asset_id: fileId })
      .execute();
    vi.spyOn(runtime.workbench, "analyze").mockResolvedValue([measured()]);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await app?.close();
    await dbCtx?.cleanup();
    if (temp) rmSync(temp, { recursive: true, force: true });
  });

  it("returns exact contained target evidence and a manual identity candidate without writes", async () => {
    const before = await snapshot();
    const evidence = await api(
      `/workbench/target-evidence?targetPath=${encodeURIComponent(targetPath)}&representationTarget=${encodeURIComponent(`movie-slot:${movieId}:${slotKey}`)}`
    );
    expect(evidence.statusCode, evidence.body).toBe(200);
    expect(evidence.json()).toMatchObject({
      state: "present",
      disposition: "conflict",
      reason: "target-present",
      target: { sizeBytes: Buffer.byteLength("existing target bytes") },
    });
    const review = await api(
      `/workbench/movie-slot-review?movieId=${encodeURIComponent(movieId)}&slot=${slotKey}&sourcePath=${encodeURIComponent(sourcePath)}`
    );
    expect(review.statusCode, review.body).toBe(200);
    expect(review.json()).toMatchObject({
      targetPath,
      representationTarget: `movie-slot:${movieId}:${slotKey}`,
      evidence: { disposition: "conflict", currentFilesComplete: true },
      candidate: {
        status: "matched",
        confidence: 1,
        match: { evidence: [{ signal: "operator-identity", detail: movieId }] },
      },
    });
    expect(await snapshot()).toEqual(before);
    expect(runtime.workbench.analyze).toHaveBeenCalledWith([sourcePath], { domain: "movie" });
  });

  it("rejects uncontained and Adult sources before analysis", async () => {
    const spy = vi.mocked(runtime.workbench.analyze);
    spy.mockClear();
    const outside = path.join(temp, "not-registered.mkv");
    writeFileSync(outside, "outside fixture");
    const result = await api(
      `/workbench/movie-slot-review?movieId=${movieId}&slot=${slotKey}&sourcePath=${encodeURIComponent(outside)}`
    );
    expect(result.statusCode).toBe(400);
    expect(spy).not.toHaveBeenCalled();
    expect(readFileSync(outside, "utf8")).toBe("outside fixture");
  });

  it("refuses unavailable source integrity evidence", async () => {
    vi.mocked(runtime.workbench.analyze).mockResolvedValueOnce([measured("unavailable")]);
    const result = await api(
      `/workbench/movie-slot-review?movieId=${movieId}&slot=${slotKey}&sourcePath=${encodeURIComponent(sourcePath)}`
    );
    expect(result.statusCode).toBe(409);
    expect(result.body).toContain("integrity or ownership");
  });

  it("keeps Observe review read-only and refuses filled-slot planning", async () => {
    const db = dbCtx.handle.db,
      before = await snapshot();
    await db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" }))
      .execute();
    const review = await api(
      `/workbench/movie-slot-review?movieId=${movieId}&slot=${slotKey}&sourcePath=${encodeURIComponent(sourcePath)}`
    );
    expect(review.statusCode, review.body).toBe(200);
    expect(review.json()).toMatchObject({ evidence: { disposition: "conflict" } });
    expect(await snapshot()).toEqual(before);
    await expect(
      runtime.workbench.createPlan(
        [
          {
            filePath: sourcePath,
            targetPath,
            targetRoot: movieRoot,
            domain: "movie",
            strategy: "copy",
            sizeBytes: 31,
            preserveSource: true,
            ownershipExpectation: "unowned:0",
            representationTarget: `movie-slot:${movieId}:${slotKey}`,
            ops: [],
            warnings: [],
            storageDeltaBytes: 31,
          },
        ],
        { origin: "manual", safeMode: true }
      )
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await snapshot()).toEqual(before);
  });
  it("refuses corrupt and audio-only sources without media changes", async () => {
    for (const candidate of [
      measured("corrupt"),
      { ...measured(), media: { ...measured().media!, video: null } },
    ]) {
      vi.mocked(runtime.workbench.analyze).mockResolvedValueOnce([candidate]);
      const before = await snapshot(),
        result = await api(
          `/workbench/movie-slot-review?movieId=${movieId}&slot=${slotKey}&sourcePath=${encodeURIComponent(sourcePath)}`
        );
      expect(result.statusCode, result.body).toBe(409);
      expect(await snapshot()).toEqual(before);
    }
  });
  it("refuses a nested Adult root before analysis even under a public parent mount", async () => {
    const privateRoot = path.join(movieRoot, "private"),
      privatePath = path.join(privateRoot, "private.mkv");
    mkdirSync(privateRoot);
    writeFileSync(privatePath, "private fixture bytes");
    const roots = runtime.workbench.roots(),
      spy = vi.spyOn(runtime.workbench, "roots").mockReturnValue([
        ...roots,
        {
          id: "adult-fixture",
          kind: "library",
          domain: "adult",
          path: privateRoot,
          writable: false,
        },
      ]);
    vi.mocked(runtime.workbench.analyze).mockClear();
    try {
      const result = await api(
        `/workbench/movie-slot-review?movieId=${movieId}&slot=${slotKey}&sourcePath=${encodeURIComponent(privatePath)}`
      );
      expect(result.statusCode, result.body).toBe(404);
      expect(runtime.workbench.analyze).not.toHaveBeenCalled();
      expect(readFileSync(privatePath, "utf8")).toBe("private fixture bytes");
    } finally {
      spy.mockRestore();
    }
  });
  it("does not realize an unavailable slot during a read", async () => {
    const before = await snapshot();
    const result = await api(
      `/workbench/movie-slot-review?movieId=${movieId}&slot=not-realized&sourcePath=${encodeURIComponent(sourcePath)}`
    );
    expect(result.statusCode, result.body).toBe(409);
    expect(await snapshot()).toEqual(before);
  });
  it("reviews an unrealized exact Episode and imports through the canonical reviewed plan", async () => {
    const db = dbCtx.handle.db,
      seriesRoot = path.join(temp, "series");
    mkdirSync(seriesRoot, { recursive: true });
    const rootId = await new RootFolderRepository(db).create({
      domain: "series",
      label: "Exact series",
      path: seriesRoot,
    });
    const profileId = await new RepresentationProfileRepository(db).create({
      name: "Exact episode profile",
      domain: "series",
      slots: [
        {
          key: "hd",
          label: "HD",
          required: true,
          qualityProfileId: null,
          rootFolderId: rootId,
          clientTag: null,
        },
      ],
    });
    const repo = new SeriesRepository(db),
      seriesId = await repo.create({
        title: "Canonical Show",
        year: 2024,
        monitored: false,
        representationProfileId: profileId,
      });
    await repo.addSeason(seriesId, 3);
    const episodeId = await repo.addEpisode(seriesId, {
      seasonNumber: 3,
      episodeNumber: 7,
      title: "Chosen Episode",
      airDate: "2024-03-07",
      monitored: false,
    });
    const episodes = await api(`/workbench/series-episodes?seriesId=${seriesId}&season=3`);
    expect(episodes.statusCode, episodes.body).toBe(200);
    expect(episodes.json()).toMatchObject({
      series: { id: seriesId, title: "Canonical Show" },
      seasons: [3],
      episodes: [{ id: episodeId, seasonNumber: 3, episodeNumber: 7 }],
      nextOffset: null,
    });
    const slots = await api(`/workbench/episode-slots?episodeId=${episodeId}`);
    expect(slots.statusCode, slots.body).toBe(200);
    expect(slots.json().representations).toEqual([{ slot: "hd", label: "HD", filePath: null }]);
    const reviewed = await api(
      `/workbench/episode-slot-review?episodeId=${episodeId}&slot=hd&sourcePath=${encodeURIComponent(sourcePath)}`
    );
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const choice = reviewed.json();
    expect(choice).toMatchObject({
      representationTarget: `episode-slot:${episodeId}:hd`,
      evidence: { state: "absent", disposition: "available" },
      candidate: {
        filePath: sourcePath,
        match: {
          domain: "episode",
          evidence: [{ signal: "operator-identity", detail: episodeId }],
        },
      },
    });
    expect(choice.targetPath).toMatch(/S03E07/);
    expect(
      await db
        .selectFrom("episode_representations")
        .selectAll()
        .where("episode_identity_id", "=", episodeId)
        .execute()
    ).toHaveLength(0);
    const plan = await runtime.workbench.createPlan(
      [
        {
          filePath: sourcePath,
          targetPath: choice.targetPath,
          targetRoot: seriesRoot,
          domain: "episode",
          strategy: "copy",
          sizeBytes: Buffer.byteLength("synthetic measured source bytes"),
          preserveSource: true,
          ownershipExpectation: "unknown:0",
          representationTarget: choice.representationTarget,
          identityRevision: choice.candidate.identityRevision,
          ops: ["copy"],
          warnings: [],
          storageDeltaBytes: 31,
        },
      ],
      { origin: "manual", safeMode: false }
    );
    await db
      .updateTable("app_settings")
      .set({ value: "0", updated_at: nowIso() })
      .where("key", "=", "runtime.denyAllSideEffects")
      .execute();
    const result = await runtime.workbench.executePlan(plan.id, { safeMode: false });
    expect(result).toMatchObject({ stale: false, imported: 1, failed: 0 });
    const links = await db
      .selectFrom("episode_file_mappings")
      .innerJoin("file_assets", "file_assets.id", "episode_file_mappings.file_asset_id")
      .select(["episode_file_mappings.episode_identity_id", "file_assets.path"])
      .where("episode_file_mappings.episode_identity_id", "=", episodeId)
      .execute();
    expect(links).toEqual([{ episode_identity_id: episodeId, path: choice.targetPath }]);
    expect(
      await db
        .selectFrom("series")
        .select("monitored")
        .where("identity_id", "=", seriesId)
        .executeTakeFirstOrThrow()
    ).toEqual({ monitored: 0 });
    expect(
      await db
        .selectFrom("episodes")
        .select("monitored")
        .where("identity_id", "=", episodeId)
        .executeTakeFirstOrThrow()
    ).toEqual({ monitored: 0 });
    expect(readFileSync(sourcePath, "utf8")).toBe("synthetic measured source bytes");
    expect(readFileSync(choice.targetPath, "utf8")).toBe("synthetic measured source bytes");
  });
  it.each(["movie", "episode"] as const)(
    "registers an existing %s file without moving, copying or changing monitoring",
    async (domain) => {
      const db = dbCtx.handle.db,
        rootPath = domain === "movie" ? movieRoot : path.join(temp, "series"),
        kind = domain === "movie" ? "movie" : "series";
      mkdirSync(rootPath, { recursive: true });
      const source = path.join(rootPath, `already-here-${domain}.mkv`);
      writeFileSync(source, `existing ${domain} bytes`);
      const beforeStat = await stat(source, { bigint: true });
      const rootId = await new RootFolderRepository(db).create({
        domain: kind,
        label: `Register ${domain}`,
        path: rootPath,
      });
      const profileId = await new RepresentationProfileRepository(db).create({
        name: `Register ${domain} profile`,
        domain: kind,
        slots: [
          {
            key: "existing",
            label: "Existing version",
            required: true,
            qualityProfileId: null,
            rootFolderId: rootId,
            clientTag: null,
          },
        ],
      });
      let identityId: string;
      if (domain === "movie")
        identityId = await new MovieRepository(db).create({
          title: "Existing Movie",
          year: 2023,
          monitored: false,
          representationProfileId: profileId,
        });
      else {
        const repo = new SeriesRepository(db),
          seriesId = await repo.create({
            title: "Existing Series",
            monitored: false,
            representationProfileId: profileId,
          });
        await repo.addSeason(seriesId, 2);
        identityId = await repo.addEpisode(seriesId, {
          seasonNumber: 2,
          episodeNumber: 4,
          monitored: false,
        });
      }
      vi.mocked(runtime.workbench.analyze).mockResolvedValueOnce([
        {
          ...measured(),
          filePath: source,
          fileName: path.basename(source),
          sizeBytes: Number(beforeStat.size),
        },
      ]);
      const reviewed = await api(
        `/workbench/${domain}-slot-review?${domain === "movie" ? "movieId" : "episodeId"}=${identityId}&slot=existing&sourcePath=${encodeURIComponent(source)}&inPlace=1`
      );
      expect(reviewed.statusCode, reviewed.body).toBe(200);
      const choice = reviewed.json();
      expect(choice).toMatchObject({
        targetPath: source,
        evidence: { state: "present", disposition: "registration" },
        candidate: {
          importStrategy: "register",
          identityRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      });
      const input = {
        filePath: source,
        targetPath: source,
        targetRoot: rootPath,
        domain,
        strategy: "register" as const,
        sizeBytes: Number(beforeStat.size),
        preserveSource: true,
        ownershipExpectation: "unknown:0",
        representationTarget: choice.representationTarget,
        identityRevision: choice.candidate.identityRevision,
        ops: ["register existing file (no media bytes changed)"],
        warnings: [],
        storageDeltaBytes: 0,
      };
      const table = domain === "movie" ? "movie_representations" : "episode_representations";
      const beforeAssets = await db.selectFrom("file_assets").select("id").execute(),
        beforeSlots = await db.selectFrom(table).select("id").execute(),
        beforeJournals = await db.selectFrom("import_plans").select("id").execute();
      await db
        .updateTable("app_settings")
        .set({ value: "1", updated_at: nowIso() })
        .where("key", "=", "runtime.denyAllSideEffects")
        .execute();
      const observePlan = await runtime.workbench.createPlan([input], {
        origin: "manual",
        safeMode: true,
      });
      const preview = await runtime.workbench.executePlan(observePlan.id, { safeMode: true });
      expect(preview).toMatchObject({ planOnly: true, stale: false, imported: 0 });
      const denied = await runtime.workbench.executePlan(observePlan.id, { safeMode: false });
      expect(denied.imported).toBe(0);
      expect(await db.selectFrom("file_assets").select("id").execute()).toEqual(beforeAssets);
      expect(await db.selectFrom(table).select("id").execute()).toEqual(beforeSlots);
      await db
        .updateTable("app_settings")
        .set({ value: "0", updated_at: nowIso() })
        .where("key", "=", "runtime.denyAllSideEffects")
        .execute();
      const plan = await runtime.workbench.createPlan([input], {
          origin: "manual",
          safeMode: false,
        }),
        done = await runtime.workbench.executePlan(plan.id, { safeMode: false });
      expect(done).toMatchObject({ stale: false, imported: 1, failed: 0 });
      const afterStat = await stat(source, { bigint: true });
      expect([
        afterStat.dev,
        afterStat.ino,
        afterStat.size,
        afterStat.mtimeNs,
        afterStat.ctimeNs,
        afterStat.nlink,
      ]).toEqual([
        beforeStat.dev,
        beforeStat.ino,
        beforeStat.size,
        beforeStat.mtimeNs,
        beforeStat.ctimeNs,
        beforeStat.nlink,
      ]);
      expect(readFileSync(source, "utf8")).toBe(`existing ${domain} bytes`);
      expect(await db.selectFrom("import_plans").select("id").execute()).toEqual(beforeJournals);
      if (domain === "movie") {
        const bound = await db
          .selectFrom("movie_representation_files as rf")
          .innerJoin("movie_representations as r", "r.id", "rf.representation_id")
          .innerJoin("movie_editions as e", "e.id", "r.edition_id")
          .select("rf.file_asset_id")
          .where("e.movie_identity_id", "=", identityId)
          .where("r.slot_key", "=", "existing")
          .execute();
        expect(bound).toHaveLength(1);
        expect(
          await db
            .selectFrom("movies")
            .select("monitored")
            .where("identity_id", "=", identityId)
            .executeTakeFirstOrThrow()
        ).toEqual({ monitored: 0 });
      } else {
        expect(
          await db
            .selectFrom("episode_file_mappings")
            .select("file_asset_id")
            .where("episode_identity_id", "=", identityId)
            .execute()
        ).toHaveLength(1);
        expect(
          await db
            .selectFrom("episodes")
            .select("monitored")
            .where("identity_id", "=", identityId)
            .executeTakeFirstOrThrow()
        ).toEqual({ monitored: 0 });
      }
    }
  );
  it("rechecks revoked sessions after held analysis", async () => {
    const beforeAuth = await api(
      `/workbench/movie-slot-review?movieId=${movieId}&slot=${slotKey}&sourcePath=${encodeURIComponent(sourcePath)}`,
      ""
    );
    expect(beforeAuth.statusCode).toBe(401);
    const sessions = await dbCtx.handle.db.selectFrom("sessions").selectAll().execute();
    expect(sessions.length).toBeGreaterThan(0);
    let release!: () => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(runtime.workbench.analyze).mockImplementationOnce(async () => {
      entered();
      await held;
      return [measured()];
    });
    const pending = api(
      `/workbench/movie-slot-review?movieId=${movieId}&slot=${slotKey}&sourcePath=${encodeURIComponent(sourcePath)}`
    );
    await enteredPromise;
    await dbCtx.handle.db.deleteFrom("sessions").execute();
    release();
    const response = await pending;
    expect(response.statusCode).toBe(403);
  });
});
