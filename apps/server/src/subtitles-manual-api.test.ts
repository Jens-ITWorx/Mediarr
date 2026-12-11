import fsp from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import Fastify, { type FastifyRequest } from "fastify";
import { serializerCompiler, validatorCompiler } from "fastify-type-provider-zod";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  MovieRepository,
  MovieRepresentationRepository,
  SeriesRepository,
  EpisodeRepresentationRepository,
} from "@mediarr/domain";
import type { Runtime } from "./services/runtime.js";
import { registerSubtitleRoutes } from "./routes/subtitles.js";

describe.each(await testDialects())("manual subtitle routes ($name)", ({ create }) => {
  let ctx: TestDbContext;
  let app: ReturnType<typeof Fastify>;
  let root: string;
  let mediaPath: string;
  let mediaFileAssetId: string;
  let externalId: string;
  let embeddedId: string;
  const enqueue = vi.fn(async (_type: string, _payload: unknown) => "job-subtitle-fixture");
  const translationProviderId = "b4a584d9-75f5-4fbb-a78b-c373fee6f315";
  const translationList = vi.fn(async () => [
    {
      id: translationProviderId,
      name: "Fixture Translate",
      kind: "libretranslate",
      configRevision: "4e1b7f46-469d-4672-92eb-7b99d2c0e7ca",
      enabled: true,
      priority: 0,
      settings: { baseUrl: "https://translate.example.test", apiKey: "•••" },
      credentialPresent: true,
      health: null,
      lastHealthAt: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastError: null,
      consecutiveFailures: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ]);
  const translationCreate = vi.fn(async () => translationProviderId);
  const translationUpdate = vi.fn(async () => undefined);
  const translationRemove = vi.fn(async () => undefined);
  const translationTest = vi.fn(async () => ({
    ok: true,
    checkedAt: "2026-01-01T00:00:00.000Z",
    detail: "Connected and translated a minimal probe from en to nl.",
    languages: 2,
    sourceLanguage: "en",
    targetLanguage: "nl",
  }));
  const translationFind = vi.fn(async () => (await translationList())[0]);
  const subtitleSearch = vi.fn(async () => ({
    candidates: [
      {
        candidate: {
          provider: "fixture-provider",
          providerPriority: 0,
          language: "en",
          forced: false,
          hearingImpaired: false,
          releaseName: "Movie",
          format: "srt",
          hashMatch: true,
          downloadRef: "fixture-ref",
        },
        score: 110,
        explanation: [{ reason: "fixture match", points: 110 }],
        eligible: true,
        rejection: null,
      },
    ],
    providerErrors: [],
  }));

  beforeEach(async () => {
    ctx = await create();
    root = mkdtempSync(path.join(tmpdir(), "mediarr-subtitle-api-"));
    mediaPath = path.join(root, "Movie.mkv");
    await fsp.writeFile(mediaPath, "media");
    const now = nowIso();
    mediaFileAssetId = randomUUID();
    await ctx.handle.db
      .insertInto("file_assets")
      .values({
        id: mediaFileAssetId,
        path: mediaPath,
        size_bytes: 5,
        mtime: null,
        media_info: null,
        discovered_at: now,
        verified_at: null,
        missing_since: null,
        created_at: now,
        updated_at: now,
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
      })
      .execute();
    externalId = randomUUID();
    embeddedId = randomUUID();
    await fsp.writeFile(
      path.join(root, "Movie.en.srt"),
      "1\n00:00:01,000 --> 00:00:02,000\nHello\n"
    );
    await ctx.handle.db
      .insertInto("subtitle_artifacts")
      .values([
        {
          id: externalId,
          media_file_asset_id: mediaFileAssetId,
          language: "en",
          forced: 0,
          hearing_impaired: 0,
          kind: "external",
          origin: "original",
          parent_artifact_id: null,
          path: path.join(root, "Movie.en.srt"),
          stream_index: null,
          provider: null,
          score: 80,
          format: "srt",
          superseded_at: null,
          created_at: now,
        },
        {
          id: embeddedId,
          media_file_asset_id: mediaFileAssetId,
          language: "nl",
          forced: 0,
          hearing_impaired: 0,
          kind: "embedded",
          origin: "original",
          parent_artifact_id: null,
          path: null,
          stream_index: 2,
          provider: null,
          score: null,
          format: null,
          superseded_at: null,
          created_at: now,
        },
      ])
      .execute();
    app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorateRequest("sessionUser", null);
    app.addHook("onRequest", async (req: FastifyRequest) => {
      const role = req.headers["x-role"];
      req.sessionUser =
        role === "anonymous"
          ? null
          : { id: "fixture", username: "fixture", role: role === "user" ? "user" : "admin" };
    });
    registerSubtitleRoutes(app, ctx.handle.db, {
      engine: { enqueue } as unknown as Runtime["engine"],
      subtitle: { search: subtitleSearch } as unknown as Runtime["subtitle"],
      subtitleTranslation: {
        list: translationList,
        create: translationCreate,
        update: translationUpdate,
        remove: translationRemove,
        test: translationTest,
        find: translationFind,
      } as unknown as Runtime["subtitleTranslation"],
    } as unknown as Runtime);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await ctx.cleanup();
    rmSync(root, { recursive: true, force: true });
    enqueue.mockClear();
    subtitleSearch.mockClear();
    translationList.mockClear();
    translationCreate.mockClear();
    translationUpdate.mockClear();
    translationRemove.mockClear();
    translationTest.mockClear();
    translationFind.mockClear();
  });

  async function linkMovie(fileId = mediaFileAssetId, slotKey?: string) {
    const db = ctx.handle.db;
    const movieId = await new MovieRepository(db).create({ title: "Linked movie" });
    const edition = await db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", movieId)
      .executeTakeFirstOrThrow();
    await new MovieRepository(db).attachFile(edition.id, fileId);
    if (slotKey) {
      const representationId = await new MovieRepresentationRepository(db).ensureSlot({
        editionId: edition.id,
        slotKey,
      });
      await new MovieRepresentationRepository(db).attachFile(representationId, fileId);
    }
    return movieId;
  }

  async function linkEpisode(fileId: string, slotKey?: string) {
    const db = ctx.handle.db;
    const repository = new SeriesRepository(db);
    const seriesId = await repository.create({ title: "Linked series" });
    await repository.addSeason(seriesId, 1);
    const episodeId = await repository.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 1 });
    await db
      .insertInto("episode_file_mappings")
      .values({ episode_identity_id: episodeId, file_asset_id: fileId })
      .execute();
    if (slotKey) {
      const representationId = await new EpisodeRepresentationRepository(db).ensureSlot({
        episodeIdentityId: episodeId,
        slotKey,
      });
      await new EpisodeRepresentationRepository(db).attachFile(representationId, fileId);
    }
    return seriesId;
  }

  async function addFile(name: string, mediaInfo: string | null) {
    const id = randomUUID();
    const now = nowIso();
    const filePath = path.join(root, name);
    await ctx.handle.db
      .insertInto("file_assets")
      .values({
        id,
        path: filePath,
        size_bytes: 5,
        mtime: null,
        media_info: mediaInfo,
        discovered_at: now,
        verified_at: null,
        missing_since: null,
        created_at: now,
        updated_at: now,
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
      })
      .execute();
    return { id, path: filePath };
  }

  async function addLanguageProfile(language: string | string[] = "de") {
    const languages = typeof language === "string" ? [language] : language;
    const id = randomUUID();
    await ctx.handle.db
      .insertInto("language_profiles")
      .values({
        id,
        name: `${languages.join(",")} fixture`,
        requirements: JSON.stringify(
          languages.map((language) => ({
            language,
            forced: "no",
            hearingImpaired: "no",
            minScore: 0,
            cutoffScore: 70,
          }))
        ),
        audio_exclusions: JSON.stringify([]),
        equivalences: JSON.stringify({}),
        created_at: nowIso(),
      })
      .execute();
    return id;
  }

  async function subtitleReadState() {
    const db = ctx.handle.db;
    return {
      files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
      artifacts: await db.selectFrom("subtitle_artifacts").selectAll().orderBy("id").execute(),
      profiles: await db.selectFrom("language_profiles").selectAll().orderBy("id").execute(),
      jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
    };
  }

  it("pages manual targets beyond the default 200-file window without effects", async () => {
    await addLanguageProfile();
    const expected: string[] = [];
    for (let index = 0; index < 201; index++) {
      const file = await addFile(
        `Page-${String(index).padStart(3, "0")}.mkv`,
        JSON.stringify({ audio: [], subtitles: [] })
      );
      expected.push(file.id);
    }
    const before = await subtitleReadState();
    const first = await app.inject({ url: "/subtitles/targets", headers: { "x-role": "user" } });
    expect(first.statusCode, first.body).toBe(200);
    expect(
      first.json().targets.map((target: { mediaFileAssetId: string }) => target.mediaFileAssetId)
    ).toEqual(expected.slice(0, 200));
    expect(first.json().pagination).toEqual({
      limit: 200,
      fileOffset: 0,
      targetOffset: 0,
      scannedFiles: 200,
      next: { fileOffset: 200, targetOffset: 0 },
      bounded: false,
    });
    const second = await app.inject({ url: "/subtitles/targets?fileOffset=200&targetOffset=0" });
    expect(second.statusCode, second.body).toBe(200);
    expect(
      second.json().targets.map((target: { mediaFileAssetId: string }) => target.mediaFileAssetId)
    ).toEqual(expected.slice(200));
    expect(second.json().pagination).toEqual({
      limit: 200,
      fileOffset: 200,
      targetOffset: 0,
      scannedFiles: 1,
      next: null,
      bounded: false,
    });
    expect(await subtitleReadState()).toEqual(before);
    expect(enqueue).not.toHaveBeenCalled();
    expect(subtitleSearch).not.toHaveBeenCalled();
  });

  it("pages manual targets within one multilingual file without losing requirements", async () => {
    const profileId = await addLanguageProfile(["de", "fr", "es"]);
    const firstFile = await addFile(
      "A-multilingual.mkv",
      JSON.stringify({ audio: [], subtitles: [] })
    );
    const secondFile = await addFile(
      "B-multilingual.mkv",
      JSON.stringify({ audio: [], subtitles: [] })
    );
    const before = await subtitleReadState();
    for (const [index, language] of ["de", "fr", "es"].entries()) {
      const response = await app.inject({
        url: `/subtitles/targets?profileId=${profileId}&limit=1&targetOffset=${index}`,
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().targets).toEqual([
        expect.objectContaining({ mediaFileAssetId: firstFile.id, language }),
      ]);
      expect(response.json().pagination).toEqual({
        limit: 1,
        fileOffset: 0,
        targetOffset: index,
        scannedFiles: 1,
        next:
          index < 2
            ? { fileOffset: 0, targetOffset: index + 1 }
            : { fileOffset: 1, targetOffset: 0 },
        bounded: false,
      });
    }
    const second = await app.inject({
      url: `/subtitles/targets?profileId=${profileId}&limit=1&fileOffset=1&targetOffset=0`,
    });
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json().targets).toEqual([
      expect.objectContaining({ mediaFileAssetId: secondFile.id, language: "de" }),
    ]);
    expect(second.json().pagination.next).toEqual({ fileOffset: 1, targetOffset: 1 });
    expect(await subtitleReadState()).toEqual(before);
    expect(enqueue).not.toHaveBeenCalled();
    expect(subtitleSearch).not.toHaveBeenCalled();
  });

  it("advances empty manual target pages past invalid and already satisfied files", async () => {
    await addLanguageProfile();
    await addFile("A-invalid.mkv", '{"audio":');
    const satisfied = await addFile(
      "B-satisfied.mkv",
      JSON.stringify({ audio: [], subtitles: [] })
    );
    const artifact = await ctx.handle.db
      .selectFrom("subtitle_artifacts")
      .selectAll()
      .where("id", "=", externalId)
      .executeTakeFirstOrThrow();
    await ctx.handle.db
      .insertInto("subtitle_artifacts")
      .values({
        ...artifact,
        id: randomUUID(),
        media_file_asset_id: satisfied.id,
        language: "de",
      })
      .execute();
    const wanted = await addFile("C-wanted.mkv", JSON.stringify({ audio: [], subtitles: [] }));
    const first = await app.inject({ url: "/subtitles/targets?limit=2" });
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().targets).toEqual([]);
    expect(first.json().pagination).toEqual({
      limit: 2,
      fileOffset: 0,
      targetOffset: 0,
      scannedFiles: 2,
      next: { fileOffset: 2, targetOffset: 0 },
      bounded: false,
    });
    const second = await app.inject({ url: "/subtitles/targets?limit=2&fileOffset=2" });
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json().targets).toEqual([
      expect.objectContaining({ mediaFileAssetId: wanted.id, language: "de" }),
    ]);
    expect(second.json().pagination).toEqual({
      limit: 2,
      fileOffset: 2,
      targetOffset: 0,
      scannedFiles: 1,
      next: null,
      bounded: false,
    });
    const stale = await app.inject({ url: "/subtitles/targets?limit=1&targetOffset=63" });
    expect(stale.statusCode, stale.body).toBe(200);
    expect(stale.json().targets).toEqual([]);
    expect(stale.json().pagination.next).toEqual({ fileOffset: 1, targetOffset: 0 });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("searches manual target media paths literally before paging", async () => {
    await addLanguageProfile();
    await ctx.handle.db
      .updateTable("file_assets")
      .set({ media_info: JSON.stringify({ audio: [], subtitles: [] }) })
      .where("id", "=", mediaFileAssetId)
      .execute();
    await addFile("A-LiteralX100wild!.mkv", JSON.stringify({ audio: [], subtitles: [] }));
    const firstFile = await addFile(
      "B-Literal_100%!.mkv",
      JSON.stringify({ audio: [], subtitles: [] })
    );
    const secondFile = await addFile(
      "C-Literal_100%!.mkv",
      JSON.stringify({ audio: [], subtitles: [] })
    );
    const before = await subtitleReadState();
    const q = encodeURIComponent("  LITERAL_100%!  ");
    for (const [fileOffset, file] of [firstFile, secondFile].entries()) {
      const response = await app.inject({
        url: `/subtitles/targets?limit=1&q=${q}&fileOffset=${fileOffset}`,
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().targets).toEqual([
        expect.objectContaining({ mediaFileAssetId: file.id, language: "de" }),
      ]);
      expect(response.json().pagination).toEqual({
        limit: 1,
        fileOffset,
        targetOffset: 0,
        scannedFiles: 1,
        next: fileOffset === 0 ? { fileOffset: 1, targetOffset: 0 } : null,
        bounded: false,
      });
    }
    for (const q of ["%", "_", "%!"]) {
      const response = await app.inject({ url: `/subtitles/targets?q=${encodeURIComponent(q)}` });
      expect(response.statusCode, response.body).toBe(200);
      expect(
        response
          .json()
          .targets.map((target: { mediaFileAssetId: string }) => target.mediaFileAssetId)
      ).toEqual([firstFile.id, secondFile.id]);
    }
    for (const q of ["de fixture", "Movie.en.srt", "no-match"]) {
      const response = await app.inject({ url: `/subtitles/targets?q=${encodeURIComponent(q)}` });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().targets).toEqual([]);
      expect(response.json().pagination).toMatchObject({
        scannedFiles: 0,
        next: null,
        bounded: false,
      });
    }
    expect(await subtitleReadState()).toEqual(before);
    expect(enqueue).not.toHaveBeenCalled();
    expect(subtitleSearch).not.toHaveBeenCalled();
  });

  it("keeps manual target paging and path search inside the linked file scope", async () => {
    const profileId = await addLanguageProfile(["de", "fr"]);
    await addFile("A-scope-foreign.mkv", JSON.stringify({ audio: [], subtitles: [] }));
    const file = await addFile("Z-scope-linked.mkv", JSON.stringify({ audio: [], subtitles: [] }));
    await linkMovie(file.id, "main");
    const before = await subtitleReadState();
    const url = `/subtitles/targets?mediaFileAssetId=${file.id}&profileId=${profileId}&limit=1`;
    for (const [targetOffset, language] of ["de", "fr"].entries()) {
      const response = await app.inject({
        url: `${url}&q=scope&targetOffset=${targetOffset}`,
        headers: { "x-role": "user" },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        profile: { id: profileId },
        file: { id: file.id, analyzed: true },
        targets: [expect.objectContaining({ mediaFileAssetId: file.id, language })],
        pagination: {
          limit: 1,
          fileOffset: 0,
          targetOffset,
          scannedFiles: 1,
          next: targetOffset === 0 ? { fileOffset: 0, targetOffset: 1 } : null,
          bounded: false,
        },
      });
    }
    for (const query of ["fileOffset=1", "q=foreign"]) {
      const response = await app.inject({ url: `${url}&${query}` });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        file: { id: file.id },
        targets: [],
        pagination: { scannedFiles: 0, next: null, bounded: false },
      });
    }
    expect(await subtitleReadState()).toEqual(before);
    expect(enqueue).not.toHaveBeenCalled();
    expect(subtitleSearch).not.toHaveBeenCalled();
  });

  it("rejects malformed manual target cursors, limits and search without effects", async () => {
    await addLanguageProfile();
    const before = await subtitleReadState();
    for (const query of [
      "fileOffset=-1",
      "fileOffset=1000001",
      "fileOffset=1.5",
      "fileOffset=no",
      "targetOffset=-1",
      "targetOffset=64",
      "targetOffset=0.5",
      "targetOffset=no",
      "limit=0",
      "limit=501",
      `q=${"x".repeat(201)}`,
    ]) {
      const response = await app.inject({ url: `/subtitles/targets?${query}` });
      expect(response.statusCode, `${query}: ${response.body}`).toBe(400);
    }
    expect(await subtitleReadState()).toEqual(before);
    expect(enqueue).not.toHaveBeenCalled();
    expect(subtitleSearch).not.toHaveBeenCalled();
  });

  it("reports manual target pagination when no profile or file analysis is available", async () => {
    await linkMovie(mediaFileAssetId);
    const pagination = {
      limit: 7,
      fileOffset: 4,
      targetOffset: 2,
      scannedFiles: 0,
      next: null,
      bounded: false,
    };
    for (const scope of ["", `&mediaFileAssetId=${mediaFileAssetId}`]) {
      const response = await app.inject({
        url: `/subtitles/targets?limit=7&fileOffset=4&targetOffset=2${scope}`,
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({ profile: null, targets: [], pagination });
    }
    await addLanguageProfile();
    const before = await subtitleReadState();
    const response = await app.inject({
      url: `/subtitles/targets?limit=7&fileOffset=4&targetOffset=2&mediaFileAssetId=${mediaFileAssetId}`,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      targets: [],
      file: { id: mediaFileAssetId, analyzed: false },
      pagination,
    });
    expect(await subtitleReadState()).toEqual(before);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("reports bounded manual target continuation only when remaining data exceeds cursor bounds", async () => {
    const languages = Array.from(
      { length: 65 },
      (_, index) => `l${String(index).padStart(2, "0")}`
    );
    const profileId = await addLanguageProfile(languages);
    const file = await addFile("Only.mkv", JSON.stringify({ audio: [], subtitles: [] }));
    const url = `/subtitles/targets?profileId=${profileId}&limit=1&targetOffset=63`;
    const bounded = await app.inject({ url });
    expect(bounded.statusCode, bounded.body).toBe(200);
    expect(bounded.json().targets).toEqual([
      expect.objectContaining({ mediaFileAssetId: file.id, language: "l63" }),
    ]);
    expect(bounded.json().pagination).toEqual({
      limit: 1,
      fileOffset: 0,
      targetOffset: 63,
      scannedFiles: 1,
      next: null,
      bounded: true,
    });
    await ctx.handle.db
      .updateTable("language_profiles")
      .set({
        requirements: JSON.stringify(
          languages.slice(0, 64).map((language) => ({
            language,
            forced: "no",
            hearingImpaired: "no",
            minScore: 0,
            cutoffScore: 70,
          }))
        ),
      })
      .where("id", "=", profileId)
      .execute();
    const complete = await app.inject({ url });
    expect(complete.statusCode, complete.body).toBe(200);
    expect(complete.json().pagination).toEqual({
      limit: 1,
      fileOffset: 0,
      targetOffset: 63,
      scannedFiles: 1,
      next: null,
      bounded: false,
    });
    const end = await app.inject({
      url: `/subtitles/targets?fileOffset=1000000&profileId=${profileId}`,
    });
    expect(end.statusCode, end.body).toBe(200);
    expect(end.json().pagination).toEqual({
      limit: 200,
      fileOffset: 1000000,
      targetOffset: 0,
      scannedFiles: 0,
      next: null,
      bounded: false,
    });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("scopes linked Movie inventory and targets before global limits without GET effects", async () => {
    const db = ctx.handle.db;
    await linkMovie(mediaFileAssetId, "main");
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/subtitles/artifacts?mediaFileAssetId=${mediaFileAssetId}`,
        })
      ).statusCode
    ).toBe(200);
    await db
      .deleteFrom("movie_edition_files")
      .where("file_asset_id", "=", mediaFileAssetId)
      .execute();
    await db
      .updateTable("file_assets")
      .set({ media_info: JSON.stringify({ audio: [], subtitles: [] }) })
      .where("id", "=", mediaFileAssetId)
      .execute();
    await addLanguageProfile();
    for (let index = 0; index < 12; index++) {
      const decoy = await addFile(
        `A-decoy-${index}.mkv`,
        JSON.stringify({ audio: [], subtitles: [] })
      );
      await db
        .insertInto("subtitle_artifacts")
        .values({
          id: randomUUID(),
          media_file_asset_id: decoy.id,
          language: "en",
          forced: 0,
          hearing_impaired: 0,
          kind: "embedded",
          origin: "original",
          parent_artifact_id: null,
          path: null,
          stream_index: 0,
          provider: null,
          score: null,
          format: null,
          superseded_at: null,
          created_at: new Date(Date.now() + index * 1000).toISOString(),
        })
        .execute();
    }
    const beforeArtifacts = await db.selectFrom("subtitle_artifacts").selectAll().execute();
    const globalArtifacts = await app.inject({
      method: "GET",
      url: "/subtitles/artifacts?limit=2",
    });
    expect(
      globalArtifacts
        .json()
        .artifacts.some((artifact: { id: string }) => artifact.id === externalId)
    ).toBe(false);
    const globalTargets = await app.inject({ method: "GET", url: "/subtitles/targets?limit=1" });
    expect(globalTargets.json().targets[0].mediaFileAssetId).not.toBe(mediaFileAssetId);
    const artifacts = await app.inject({
      method: "GET",
      url: `/subtitles/artifacts?limit=2&mediaFileAssetId=${mediaFileAssetId}`,
      headers: { "x-role": "user" },
    });
    expect(artifacts.statusCode, artifacts.body).toBe(200);
    expect(artifacts.json()).toMatchObject({
      file: { id: mediaFileAssetId, path: mediaPath, analyzed: true },
      artifacts: expect.arrayContaining([
        expect.objectContaining({ id: externalId, representationSlot: "main" }),
        expect.objectContaining({ id: embeddedId, representationSlot: "main" }),
      ]),
    });
    const targets = await app.inject({
      method: "GET",
      url: `/subtitles/targets?limit=1&mediaFileAssetId=${mediaFileAssetId}`,
      headers: { "x-role": "user" },
    });
    expect(targets.statusCode, targets.body).toBe(200);
    expect(targets.json()).toMatchObject({
      file: { id: mediaFileAssetId, path: mediaPath, analyzed: true },
      targets: [expect.objectContaining({ mediaFileAssetId, language: "de" })],
    });
    expect(await db.selectFrom("subtitle_artifacts").selectAll().execute()).toEqual(
      beforeArtifacts
    );
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("rejects malformed, unknown, missing and unlinked scoped files before profile lookup", async () => {
    const db = ctx.handle.db;
    for (const route of ["artifacts", "targets"]) {
      const url = `/subtitles/${route}?mediaFileAssetId=`;
      expect((await app.inject({ method: "GET", url: `${url}invalid` })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: `${url}${randomUUID()}` })).statusCode).toBe(
        404
      );
      expect(
        (await app.inject({ method: "GET", url: `${url}${mediaFileAssetId}` })).statusCode
      ).toBe(404);
      expect(
        (
          await app.inject({
            method: "GET",
            url: `${url}${mediaFileAssetId}`,
            headers: { "x-role": "anonymous" },
          })
        ).statusCode
      ).toBe(401);
    }
    await linkMovie();
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/subtitles/targets?mediaFileAssetId=${mediaFileAssetId}`,
        })
      ).json()
    ).toMatchObject({
      file: { id: mediaFileAssetId, analyzed: false },
      targets: [],
      notice: expect.stringMatching(/analy/i),
    });
    await db
      .updateTable("file_assets")
      .set({ missing_since: nowIso() })
      .where("id", "=", mediaFileAssetId)
      .execute();
    for (const route of ["artifacts", "targets"])
      expect(
        (
          await app.inject({
            method: "GET",
            url: `/subtitles/${route}?mediaFileAssetId=${mediaFileAssetId}`,
          })
        ).statusCode
      ).toBe(404);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("handles linked Episode overrides, disabled slots and unanalyzed media conservatively", async () => {
    const db = ctx.handle.db;
    const file = await addFile("Episode.mkv", JSON.stringify({ audio: [], subtitles: [] }));
    const seriesId = await linkEpisode(file.id, "main");
    await db.deleteFrom("episode_file_mappings").where("file_asset_id", "=", file.id).execute();
    const requestedId = await addLanguageProfile("de");
    const overrideId = await addLanguageProfile("nl");
    const profileId = randomUUID();
    const now = nowIso();
    await db
      .insertInto("representation_profiles")
      .values({
        id: profileId,
        name: "Subtitle slot policy",
        domain: "series",
        slots: JSON.stringify([
          { key: "main", lifecycle: { subtitlesEnabled: true, subtitleProfileId: overrideId } },
        ]),
        is_default: 1,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const url = `/subtitles/targets?mediaFileAssetId=${file.id}`;
    const overridden = await app.inject({ method: "GET", url });
    expect(overridden.statusCode, overridden.body).toBe(200);
    expect(overridden.json().targets).toEqual([expect.objectContaining({ language: "nl" })]);
    const explicitUrl = `${url}&profileId=${requestedId}`;
    const explicit = await app.inject({ method: "GET", url: explicitUrl });
    expect(explicit.statusCode, explicit.body).toBe(200);
    expect(explicit.json().targets).toEqual([expect.objectContaining({ language: "de" })]);
    await db
      .updateTable("representation_profiles")
      .set({
        slots: JSON.stringify([
          { key: "main", lifecycle: { subtitlesEnabled: false, subtitleProfileId: overrideId } },
        ]),
      })
      .where("id", "=", profileId)
      .execute();
    expect((await app.inject({ method: "GET", url })).json().targets).toEqual([]);
    expect((await app.inject({ method: "GET", url: explicitUrl })).json().targets).toEqual([]);
    await db
      .updateTable("file_assets")
      .set({ media_info: '{"audio":' })
      .where("id", "=", file.id)
      .execute();
    const malformed = await app.inject({ method: "GET", url });
    expect(malformed.statusCode, malformed.body).toBe(200);
    expect(malformed.json()).toMatchObject({
      file: { id: file.id, path: file.path, analyzed: false },
      targets: [],
      notice: expect.stringMatching(/analy/i),
    });
    for (const mediaInfo of [
      null,
      "null",
      "[]",
      "{}",
      '{"audio":null}',
      '{"audio":{}}',
      '{"audio":[null]}',
      '{"audio":[{"language":3}]}',
    ]) {
      await db
        .updateTable("file_assets")
        .set({ media_info: mediaInfo })
        .where("id", "=", file.id)
        .execute();
      const response = await app.inject({ method: "GET", url });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        file: { id: file.id, analyzed: false },
        targets: [],
        notice: expect.stringMatching(/analy/i),
      });
    }
    expect(seriesId).toBeTruthy();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("lists inventory, exposes read-only timing preview, and never previews as a mutation", async () => {
    const listed = await app.inject({
      method: "GET",
      url: "/subtitles/artifacts",
      headers: { "x-role": "user" },
    });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json().artifacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: externalId, kind: "external", language: "en" }),
        expect.objectContaining({ id: embeddedId, kind: "embedded", language: "nl" }),
      ])
    );
    const preview = await app.inject({
      method: "GET",
      url: `/subtitles/sync/preview?artifactId=${externalId}&offsetMs=1500`,
      headers: { "x-role": "user" },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({ cueCount: 1, clampedCueCount: 0, offsetMs: 1500 });
    expect(preview.json().targetPath).toContain("synced-plus1500ms.srt");
    // VI059: bounded cue text for the frame preview; this file maps to no title, so no backdrop
    expect(preview.json().cueTextHidden).toBe(false);
    expect(Array.isArray(preview.json().cues[0].text)).toBe(true);
    expect(preview.json().backdropUrl).toBeNull();
    expect(await ctx.handle.db.selectFrom("subtitle_artifacts").selectAll().execute()).toHaveLength(
      2
    );
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("pages the complete active artifact inventory in deterministic order without effects", async () => {
    const before = await ctx.handle.db.selectFrom("subtitle_artifacts").selectAll().execute();
    const expected = [externalId, embeddedId].sort().reverse();
    for (const offset of [0, 1, 2]) {
      const response = await app.inject({
        url: `/subtitles/artifacts?limit=1&offset=${offset}`,
        headers: { "x-role": "user" },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().artifacts.map((item: { id: string }) => item.id)).toEqual(
        expected.slice(offset, offset + 1)
      );
      expect(response.json().pagination).toEqual({ limit: 1, offset, hasMore: offset === 0 });
    }
    expect(await ctx.handle.db.selectFrom("subtitle_artifacts").selectAll().execute()).toEqual(
      before
    );
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("searches artifact language and literal paths before pagination without wildcard expansion", async () => {
    // Search includes the full media path. Keep language probes independent of the
    // random temporary-directory suffix (which can itself contain "nl").
    const searchRoot = "/fixture/subtitle-search";
    await ctx.handle.db
      .updateTable("file_assets")
      .set({ path: `${searchRoot}/Movie.mkv` })
      .where("id", "=", mediaFileAssetId)
      .execute();
    await ctx.handle.db
      .updateTable("subtitle_artifacts")
      .set({ path: `${searchRoot}/Literal_100%.srt` })
      .where("id", "=", externalId)
      .execute();
    for (const [query, ids] of [
      ["NL", [embeddedId]],
      ["100%", [externalId]],
      ["Literal_", [externalId]],
      ["missing", []],
      ["!", []],
    ] as const) {
      const response = await app.inject({
        url: `/subtitles/artifacts?limit=1&q=${encodeURIComponent(query)}`,
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().artifacts.map((item: { id: string }) => item.id)).toEqual(ids);
      expect(response.json().pagination, `query: ${query}`).toEqual({
        limit: 1,
        offset: 0,
        hasMore: false,
      });
    }
    const sharedPath = await app.inject({
      url: "/subtitles/artifacts?limit=1&q=subtitle-search",
    });
    expect(sharedPath.statusCode, sharedPath.body).toBe(200);
    expect(sharedPath.json().artifacts).toHaveLength(1);
    expect(sharedPath.json().pagination).toEqual({ limit: 1, offset: 0, hasMore: true });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("rejects unbounded artifact paging and search input", async () => {
    for (const query of ["offset=-1", "offset=1000001", "offset=1.5", `q=${"x".repeat(201)}`]) {
      const response = await app.inject({ url: `/subtitles/artifacts?${query}` });
      expect(response.statusCode, response.body).toBe(400);
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("lists bounded missing-subtitle targets without mutating the inventory", async () => {
    const now = nowIso();
    await ctx.handle.db
      .updateTable("file_assets")
      .set({ media_info: JSON.stringify({ audio: [], subtitles: [] }), updated_at: now })
      .where("id", "=", mediaFileAssetId)
      .execute();
    await ctx.handle.db
      .insertInto("language_profiles")
      .values({
        id: randomUUID(),
        name: "Missing subtitle fixture",
        requirements: JSON.stringify([
          { language: "de", forced: "no", hearingImpaired: "no", minScore: 0, cutoffScore: 70 },
        ]),
        audio_exclusions: JSON.stringify([]),
        equivalences: JSON.stringify({}),
        created_at: now,
      })
      .execute();

    const before = await ctx.handle.db.selectFrom("subtitle_artifacts").select("id").execute();
    const wanted = await app.inject({
      method: "GET",
      url: "/subtitles/targets?limit=10",
      headers: { "x-role": "user" },
    });
    expect(wanted.statusCode, wanted.body).toBe(200);
    expect(wanted.json()).toMatchObject({
      profile: { name: "Missing subtitle fixture" },
      targets: [
        expect.objectContaining({
          mediaFileAssetId,
          mediaTitle: "Movie",
          language: "de",
          forced: "no",
          hearingImpaired: "no",
          existingScore: null,
        }),
      ],
    });
    const after = await ctx.handle.db.selectFrom("subtitle_artifacts").select("id").execute();
    expect(after).toHaveLength(before.length);
    expect(enqueue).not.toHaveBeenCalled();
    expect(subtitleSearch).not.toHaveBeenCalled();
  });

  it("selects an explicit target profile while preserving deterministic default and file scope", async () => {
    const db = ctx.handle.db;
    const now = nowIso();
    const audio = JSON.stringify({ audio: [], subtitles: [] });
    await db
      .updateTable("file_assets")
      .set({ media_info: audio, updated_at: now })
      .where("id", "=", mediaFileAssetId)
      .execute();
    await linkMovie(mediaFileAssetId);

    const defaultProfile = {
      id: "00000000-0000-4000-8000-000000000001",
      name: "Earlier ID",
      language: "de",
    };
    const selectedProfile = {
      id: "00000000-0000-4000-8000-000000000002",
      name: "Later ID",
      language: "fr",
    };
    const profiles = [selectedProfile, defaultProfile];
    await db
      .insertInto("language_profiles")
      .values(
        profiles.map(({ id, name, language }) => ({
          id,
          name,
          requirements: JSON.stringify([
            { language, forced: "no", hearingImpaired: "no", minScore: 0, cutoffScore: 70 },
          ]),
          audio_exclusions: JSON.stringify([]),
          equivalences: JSON.stringify({}),
          created_at: now,
        }))
      )
      .execute();

    const beforeArtifacts = await db.selectFrom("subtitle_artifacts").selectAll().execute();
    const beforeFiles = await db
      .selectFrom("file_assets")
      .select(["id", "media_info", "updated_at"])
      .execute();
    const beforeProfiles = await db.selectFrom("language_profiles").selectAll().execute();

    const defaultTargets = await app.inject({
      method: "GET",
      url: "/subtitles/targets?limit=10",
      headers: { "x-role": "user" },
    });
    expect(defaultTargets.statusCode, defaultTargets.body).toBe(200);
    expect(defaultTargets.json()).toMatchObject({
      profile: { id: defaultProfile.id, name: defaultProfile.name },
      targets: [expect.objectContaining({ mediaFileAssetId, language: "de" })],
    });

    const selected = await app.inject({
      method: "GET",
      url: `/subtitles/targets?limit=1&mediaFileAssetId=${mediaFileAssetId}&profileId=${selectedProfile.id}`,
      headers: { "x-role": "user" },
    });
    expect(selected.statusCode, selected.body).toBe(200);
    expect(selected.json()).toMatchObject({
      profile: { id: selectedProfile.id, name: selectedProfile.name },
      file: { id: mediaFileAssetId, path: mediaPath, analyzed: true },
      targets: [expect.objectContaining({ mediaFileAssetId, language: "fr" })],
    });
    expect(selected.json().targets).toHaveLength(1);
    expect(await db.selectFrom("subtitle_artifacts").selectAll().execute()).toEqual(
      beforeArtifacts
    );
    expect(
      await db.selectFrom("file_assets").select(["id", "media_info", "updated_at"]).execute()
    ).toEqual(beforeFiles);
    expect(await db.selectFrom("language_profiles").selectAll().execute()).toEqual(beforeProfiles);
    expect(enqueue).not.toHaveBeenCalled();
    expect(subtitleSearch).not.toHaveBeenCalled();
  });

  it("rejects malformed and unknown explicit target profile IDs", async () => {
    await addLanguageProfile("de");
    const malformed = await app.inject({
      method: "GET",
      url: "/subtitles/targets?profileId=not-a-uuid",
      headers: { "x-role": "user" },
    });
    expect(malformed.statusCode, malformed.body).toBe(400);

    const unknown = await app.inject({
      method: "GET",
      url: `/subtitles/targets?profileId=${randomUUID()}`,
      headers: { "x-role": "user" },
    });
    expect(unknown.statusCode, unknown.body).toBe(404);
    expect(enqueue).not.toHaveBeenCalled();
    expect(subtitleSearch).not.toHaveBeenCalled();
  });

  it("keeps an explicitly selected corrupt target profile closed without falling back", async () => {
    const db = ctx.handle.db;
    const now = nowIso();
    await db
      .updateTable("file_assets")
      .set({ media_info: JSON.stringify({ audio: [], subtitles: [] }), updated_at: now })
      .where("id", "=", mediaFileAssetId)
      .execute();
    const validProfileId = await addLanguageProfile("de");
    const corruptProfileId = randomUUID();
    await db
      .insertInto("language_profiles")
      .values({
        id: corruptProfileId,
        name: "Corrupt selected profile",
        requirements: "not-json",
        audio_exclusions: JSON.stringify([]),
        equivalences: JSON.stringify({}),
        created_at: new Date(Date.now() + 1_000).toISOString(),
      })
      .execute();

    const response = await app.inject({
      method: "GET",
      url: `/subtitles/targets?profileId=${corruptProfileId}`,
      headers: { "x-role": "user" },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      profile: { id: corruptProfileId, name: "Corrupt selected profile" },
      targets: [],
      notice: "The selected subtitle language profile is invalid; repair it before searching.",
      noticeCode: "invalid_profile",
      pagination: {
        limit: 200,
        fileOffset: 0,
        targetOffset: 0,
        scannedFiles: 0,
        next: null,
        bounded: false,
      },
    });
    expect(response.json().profile.id).not.toBe(validProfileId);
    expect(enqueue).not.toHaveBeenCalled();
    expect(subtitleSearch).not.toHaveBeenCalled();
  });

  it("allows read-only provider candidate search and queues server-rebound placement", async () => {
    const search = await app.inject({
      method: "POST",
      url: "/subtitles/search",
      headers: { "x-role": "user" },
      payload: {
        mediaFileAssetId,
        language: "en",
        forced: "no",
        hearingImpaired: "no",
        mediaTitle: "Movie",
        minScore: 0,
        cutoffScore: 70,
      },
    });
    expect(search.statusCode, search.body).toBe(200);
    expect(search.json()).toMatchObject({
      mediaFileAssetId,
      mediaPath,
      candidates: [expect.objectContaining({ score: 110, eligible: true })],
      providerErrors: [],
    });
    expect(subtitleSearch).toHaveBeenCalledWith({
      requirement: {
        language: "en",
        forced: "no",
        hearingImpaired: "no",
        minScore: 0,
        cutoffScore: 70,
      },
      mediaPath,
      // ST072: equivalences follow this file's effective subtitle profile
      mediaFileAssetId,
      query: { mediaTitle: "Movie" },
    });
    expect(enqueue).not.toHaveBeenCalled();

    const denied = await app.inject({
      method: "POST",
      url: "/subtitles/place",
      headers: { "x-role": "user" },
      payload: {
        mediaFileAssetId,
        language: "en",
        forced: "no",
        hearingImpaired: "no",
        candidate: { provider: "fixture-provider", downloadRef: "fixture-ref" },
      },
    });
    expect(denied.statusCode).toBe(403);

    const place = await app.inject({
      method: "POST",
      url: "/subtitles/place",
      payload: {
        mediaFileAssetId,
        language: "en",
        forced: "no",
        hearingImpaired: "no",
        candidate: { provider: "fixture-provider", downloadRef: "fixture-ref" },
      },
    });
    expect(place.statusCode, place.body).toBe(202);
    expect(enqueue).toHaveBeenCalledWith(
      "subtitles.place",
      expect.objectContaining({
        mediaFileAssetId,
        requirement: expect.objectContaining({ language: "en", minScore: 0, cutoffScore: 70 }),
        query: { mediaTitle: "Movie" },
        candidate: { provider: "fixture-provider", downloadRef: "fixture-ref" },
      }),
      expect.objectContaining({ resourceRef: `subtitle:${mediaFileAssetId}` })
    );
  });

  it("requires an administrator for transformation jobs and enqueues validated sync/extract work", async () => {
    const denied = await app.inject({
      method: "POST",
      url: "/subtitles/sync",
      headers: { "x-role": "user" },
      payload: { artifactId: externalId, offsetMs: 1500 },
    });
    expect(denied.statusCode).toBe(403);
    expect(enqueue).not.toHaveBeenCalled();

    const sync = await app.inject({
      method: "POST",
      url: "/subtitles/sync",
      payload: { artifactId: externalId, offsetMs: 1500 },
    });
    expect(sync.statusCode, sync.body).toBe(202);
    expect(sync.json()).toEqual({ jobId: "job-subtitle-fixture" });
    const extract = await app.inject({
      method: "POST",
      url: "/subtitles/extract",
      payload: { artifactId: embeddedId },
    });
    expect(extract.statusCode, extract.body).toBe(202);
    expect(enqueue.mock.calls.map(([type, payload]) => [type, payload])).toEqual([
      ["subtitles.sync", { artifactId: externalId, offsetMs: 1500 }],
      ["subtitles.extract", { artifactId: embeddedId }],
    ]);
  });

  it("does not allow unsupported or zero-offset transformations", async () => {
    const zero = await app.inject({
      method: "GET",
      url: `/subtitles/sync/preview?artifactId=${externalId}&offsetMs=0`,
    });
    expect(zero.statusCode).toBe(400);
    const anonymous = await app.inject({
      method: "GET",
      url: "/subtitles/artifacts",
      headers: { "x-role": "anonymous" },
    });
    expect(anonymous.statusCode).toBe(401);
  });

  it("manages redacted translation endpoints and queues a pinned provider-backed translation", async () => {
    const list = await app.inject({
      method: "GET",
      url: "/subtitles/translation/providers",
      headers: { "x-role": "user" },
    });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().providers).toEqual([
      expect.objectContaining({
        id: translationProviderId,
        credentialPresent: true,
        settings: expect.objectContaining({ apiKey: "•••" }),
      }),
    ]);

    const deniedCreate = await app.inject({
      method: "POST",
      url: "/subtitles/translation/providers",
      headers: { "x-role": "user" },
      payload: {
        name: "Translate",
        baseUrl: "https://translate.example.test",
        apiKey: "never-return-this",
      },
    });
    expect(deniedCreate.statusCode).toBe(403);

    const created = await app.inject({
      method: "POST",
      url: "/subtitles/translation/providers",
      payload: {
        name: "Translate",
        baseUrl: "https://translate.example.test",
        apiKey: "stored-secret",
        enabled: true,
        priority: 10,
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(translationCreate).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Translate", enabled: true, priority: 10 })
    );

    const tested = await app.inject({
      method: "POST",
      url: `/subtitles/translation/providers/${translationProviderId}/test`,
    });
    expect(tested.statusCode, tested.body).toBe(200);
    expect(tested.json()).toMatchObject({ ok: true, languages: 2 });

    translationTest.mockRejectedValueOnce(
      new Error('Translation provider "Fixture Translate" is disabled; enable it before use')
    );
    const disabledTest = await app.inject({
      method: "POST",
      url: `/subtitles/translation/providers/${translationProviderId}/test`,
    });
    expect(disabledTest.statusCode, disabledTest.body).toBe(400);

    const updated = await app.inject({
      method: "PUT",
      url: `/subtitles/translation/providers/${translationProviderId}`,
      payload: { enabled: false },
    });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(translationUpdate).toHaveBeenCalledWith(translationProviderId, { enabled: false });

    const deniedTranslation = await app.inject({
      method: "POST",
      url: "/subtitles/translate",
      headers: { "x-role": "user" },
      payload: { artifactId: externalId, targetLanguage: "nl", providerId: translationProviderId },
    });
    expect(deniedTranslation.statusCode).toBe(403);

    const queued = await app.inject({
      method: "POST",
      url: "/subtitles/translate",
      payload: { artifactId: externalId, targetLanguage: "nl", providerId: translationProviderId },
    });
    expect(queued.statusCode, queued.body).toBe(202);
    expect(enqueue).toHaveBeenCalledWith(
      "subtitles.translate",
      {
        artifactId: externalId,
        targetLanguage: "nl",
        providerId: translationProviderId,
        providerConfigRevision: "4e1b7f46-469d-4672-92eb-7b99d2c0e7ca",
      },
      expect.objectContaining({
        resourceRef: `subtitle:${externalId}`,
        maxAttempts: 3,
        backoffBaseMs: 30_000,
      })
    );

    const deleted = await app.inject({
      method: "DELETE",
      url: `/subtitles/translation/providers/${translationProviderId}`,
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(translationRemove).toHaveBeenCalledWith(translationProviderId);
  });
});
