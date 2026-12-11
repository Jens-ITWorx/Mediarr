import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, sql } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type * as StorageModule from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

const contentSnapshotRace = vi.hoisted(() => {
  let afterSnapshot: (() => void | Promise<void>) | undefined;
  return {
    arm(callback: () => void | Promise<void>) {
      afterSnapshot = callback;
    },
    async fire() {
      const callback = afterSnapshot;
      afterSnapshot = undefined;
      await callback?.();
    },
    reset() {
      afterSnapshot = undefined;
    },
  };
});

vi.mock("@mediarr/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof StorageModule>();
  return {
    ...actual,
    sourceContentSnapshot: async (...args: Parameters<typeof actual.sourceContentSnapshot>) => {
      const snapshot = await actual.sourceContentSnapshot(...args);
      await contentSnapshotRace.fire();
      return snapshot;
    },
  };
});

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let library: string;
let cookie: string;

beforeEach(async () => {
  contentSnapshotRace.reset();
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-series-reconstruction-"));
  library = path.join(tmp, "series");
  mkdirSync(library);
  dbCtx = await createSqliteTestDb();
  runtime = createRuntime(dbCtx.handle.db, {
    dataDir: tmp,
    libraryRoots: { movie: path.join(tmp, "movies"), series: library },
    importRoots: [],
  });
  app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = "mediarr_session=" + setup.cookies.find((entry) => entry.name === "mediarr_session")!.value;
});

afterEach(async () => {
  contentSnapshotRace.reset();
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

function validSeriesNfo(tvdb = "12345", title = "Authoritative Series") {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<tvshow>",
    "  <title>" + title + "</title>",
    "  <year>2024</year>",
    '  <uniqueid type="tvdb" default="true">' + tvdb + "</uniqueid>",
    '  <uniqueid type="tmdb">67890</uniqueid>',
    "</tvshow>",
  ].join("\n");
}

function validEpisodeNfo(
  title = "Pilot",
  showTitle = "Authoritative Series",
  season = 1,
  episode = 1
) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<episodedetails>",
    "  <title>" + title + "</title>",
    "  <showtitle>" + showTitle + "</showtitle>",
    "  <season>" + String(season) + "</season>",
    "  <episode>" + String(episode) + "</episode>",
    "</episodedetails>",
  ].join("\n");
}

async function seedCandidate(
  options: {
    showName?: string;
    seasonName?: string;
    mediaName?: string;
    mediaBytes?: string;
    tvshowNfo?: string | Buffer | null;
    episodeNfo?: string | Buffer | null;
    extraVideos?: Record<string, string>;
  } = {}
) {
  const showDir = path.join(library, options.showName ?? "Opaque Show");
  const seasonDir = path.join(showDir, options.seasonName ?? "Season 01");
  mkdirSync(seasonDir, { recursive: true });
  const mediaName = options.mediaName ?? "unhelpful-name.mkv";
  const mediaPath = path.join(seasonDir, mediaName);
  writeFileSync(mediaPath, options.mediaBytes ?? "episode bytes that must never change");
  const episodeNfoPath = path.join(
    seasonDir,
    path.basename(mediaName, path.extname(mediaName)) + ".nfo"
  );
  if (options.episodeNfo !== null)
    writeFileSync(episodeNfoPath, options.episodeNfo ?? validEpisodeNfo());
  const seriesNfoPath = path.join(showDir, "tvshow.nfo");
  if (options.tvshowNfo !== null)
    writeFileSync(seriesNfoPath, options.tvshowNfo ?? validSeriesNfo());
  for (const [name, bytes] of Object.entries(options.extraVideos ?? {}))
    writeFileSync(path.join(seasonDir, name), bytes);

  const existingRoot = await dbCtx.handle.db
    .selectFrom("root_folders")
    .select("id")
    .where("domain", "=", "series")
    .where("path", "=", library)
    .executeTakeFirst();
  const rootId = existingRoot?.id ?? randomUUID();
  const existingProfile = await dbCtx.handle.db
    .selectFrom("representation_profiles")
    .select("id")
    .where("domain", "=", "series")
    .where("name", "=", "Series HD")
    .executeTakeFirst();
  const profileId = existingProfile?.id ?? randomUUID();
  const now = nowIso();
  if (!existingRoot)
    await dbCtx.handle.db
      .insertInto("root_folders")
      .values({ id: rootId, domain: "series", path: library, label: "Series", created_at: now })
      .execute();
  if (!existingProfile)
    await dbCtx.handle.db
      .insertInto("representation_profiles")
      .values({
        id: profileId,
        name: "Series HD",
        domain: "series",
        slots: JSON.stringify([
          {
            key: "1080p",
            label: "1080p",
            qualityProfileId: null,
            rootFolderId: rootId,
            clientTag: null,
            required: true,
          },
        ]),
        is_default: 0,
        created_at: now,
        updated_at: now,
      })
      .execute();

  const scan = await app.inject({
    method: "GET",
    url: "/api/v1/recovery/video/scan?rootId=library%3Aseries&limit=50",
    headers: { cookie },
  });
  expect(scan.statusCode, scan.body).toBe(200);
  const relativePath = path.relative(library, mediaPath).split(path.sep).join("/");
  const candidate = scan
    .json<{ candidates: Array<{ id: string; relativePath: string; domain: string }> }>()
    .candidates.find((entry) => entry.relativePath === relativePath)!;
  expect(candidate).toBeDefined();
  expect(candidate.domain).toBe("series");

  return {
    candidate,
    mediaPath,
    episodeNfoPath,
    seriesNfoPath,
    profileId,
    rootFolderId: rootId,
    selection: {
      rootId: "library:series",
      relativePath: candidate.relativePath,
      candidateId: candidate.id,
      representationProfileId: profileId,
      slotKey: "1080p",
    },
  };
}

async function preview(selection: Awaited<ReturnType<typeof seedCandidate>>["selection"]) {
  return app.inject({
    method: "POST",
    url: "/api/v1/recovery/video/reconstruct-series/preview",
    headers: { cookie },
    payload: selection,
  });
}

async function applyReviewed(
  selection: Awaited<ReturnType<typeof seedCandidate>>["selection"],
  previewToken: string
) {
  return app.inject({
    method: "POST",
    url: "/api/v1/recovery/video/reconstruct-series/apply",
    headers: { cookie },
    payload: { ...selection, previewToken },
  });
}

async function setObserve(enabled: boolean) {
  const now = nowIso();
  await dbCtx.handle.db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: enabled ? "1" : "0", updated_at: now })
    .onConflict((conflict) =>
      conflict.column("key").doUpdateSet({ value: enabled ? "1" : "0", updated_at: now })
    )
    .execute();
}

function replaceWithFileSymlink(filePath: string): void {
  const targetPath = `${filePath}.symlink-target`;
  renameSync(filePath, targetPath);
  symlinkSync(targetPath, filePath, "file");
}

describe("bounded Series first-run reconstruction", () => {
  it.each([false, true])("preserves recovery admission and idempotence (profile missing before apply: %s)", async (missingBeforeApply) => {
    const seeded = await seedCandidate();
    const db = dbCtx.handle.db;
    const qualityId = randomUUID();
    const now = nowIso();
    await db
      .insertInto("quality_profiles")
      .values({
        id: qualityId,
        name: "Recovery policy",
        items: "[]",
        cutoff: "SD",
        upgrades_allowed: 1,
        min_format_score: 0,
        cutoff_format_score: null,
        format_scores: "{}",
        size_limits: "{}",
        created_at: now,
        updated_at: now,
      })
      .execute();
    const profile = await db
      .selectFrom("representation_profiles")
      .select("slots")
      .where("id", "=", seeded.profileId)
      .executeTakeFirstOrThrow();
    const slots = JSON.parse(profile.slots) as Array<Record<string, unknown>>;
    await db
      .updateTable("representation_profiles")
      .set({
        slots: JSON.stringify(slots.map((slot) => ({ ...slot, qualityProfileId: qualityId }))),
      })
      .where("id", "=", seeded.profileId)
      .execute();
    const reviewed = await preview(seeded.selection);
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const beforeIdentities = await db.selectFrom("media_identities").selectAll().execute();
    const beforeFiles = await db.selectFrom("file_assets").selectAll().execute();
    const paths = [seeded.mediaPath];
    const bytes = paths.map((file) => readFileSync(file));
    if (!missingBeforeApply) {
      const accepted = await applyReviewed(seeded.selection, reviewed.json().previewToken);
      expect(accepted.statusCode, accepted.body).toBe(200);
      const representations = await db.selectFrom("episode_representations").selectAll().execute();
      expect(representations).toHaveLength(paths.length);
      expect(representations.every((row) => row.quality_profile_id === qualityId)).toBe(true);
      expect((await db.selectFrom("quality_profiles").select("updated_at").where("id", "=", qualityId).executeTakeFirstOrThrow()).updated_at).toBe(now);
      await db.deleteFrom("quality_profiles").where("id", "=", qualityId).execute();
      const retry = await applyReviewed(seeded.selection, reviewed.json().previewToken);
      expect(retry.statusCode, retry.body).toBe(200);
      expect(retry.json().status).toBe("already-reconstructed");
      expect(await db.selectFrom("episode_representations").selectAll().execute()).toEqual(representations);
      expect(paths.map((file) => readFileSync(file))).toEqual(bytes);
      return;
    }
    await db.deleteFrom("quality_profiles").where("id", "=", qualityId).execute();
    const refused = await applyReviewed(seeded.selection, reviewed.json().previewToken);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.body).toMatch(/quality profile/i);
    expect(await db.selectFrom("media_identities").selectAll().execute()).toEqual(beforeIdentities);
    expect(await db.selectFrom("file_assets").selectAll().execute()).toEqual(beforeFiles);
    expect(paths.map((file) => readFileSync(file))).toEqual(bytes);
  });

  it("previews one NFO-authoritative episode even when the season folder contains other videos", async () => {
    const seeded = await seedCandidate({
      extraVideos: { "another-episode.mkv": "another episode that is not selected" },
    });
    const before = readFileSync(seeded.mediaPath);

    const response = await preview(seeded.selection);

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      status: "ready",
      identity: {
        title: "Authoritative Series",
        year: 2024,
        aliases: [
          { provider: "tvdb", namespace: "series", value: "12345" },
          { provider: "tmdb", namespace: "series", value: "67890" },
        ],
      },
      episode: { title: "Pilot", seasonNumber: 1, episodeNumber: 1 },
      selection: { representationProfileId: seeded.profileId, slotKey: "1080p" },
      source: {
        rootId: "library:series",
        relativePath: seeded.candidate.relativePath,
      },
      mediaBytesMutated: false,
    });
    expect(response.json().mediaSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(response.json().episodeNfoSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(response.json().seriesNfoSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(response.json().previewToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(response.body).not.toContain(tmp);
    expect(response.body).not.toContain(seeded.mediaPath);
    expect(readFileSync(seeded.mediaPath)).toEqual(before);
  });

  it("atomically reconstructs the Series, season, episode, representation, inventory and ownership graph", async () => {
    const seeded = await seedCandidate();
    const before = readFileSync(seeded.mediaPath);
    const reviewed = await preview(seeded.selection);
    expect(reviewed.statusCode, reviewed.body).toBe(200);

    const response = await applyReviewed(seeded.selection, reviewed.json().previewToken);

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      status: "reconstructed",
      identity: { title: "Authoritative Series", year: 2024 },
      episode: { title: "Pilot", seasonNumber: 1, episodeNumber: 1 },
      mediaBytesMutated: false,
    });
    expect(response.body).not.toContain(tmp);

    const identities = await dbCtx.handle.db
      .selectFrom("media_identities")
      .select(["id", "kind"])
      .execute();
    expect(identities.map((entry) => entry.kind).sort()).toEqual(["episode", "series"]);
    const seriesIdentity = identities.find((entry) => entry.kind === "series")!;
    const episodeIdentity = identities.find((entry) => entry.kind === "episode")!;

    expect(await dbCtx.handle.db.selectFrom("series").selectAll().execute()).toEqual([
      expect.objectContaining({
        identity_id: seriesIdentity.id,
        title: "Authoritative Series",
        year: 2024,
        representation_profile_id: seeded.profileId,
      }),
    ]);
    expect(await dbCtx.handle.db.selectFrom("seasons").selectAll().execute()).toEqual([
      expect.objectContaining({
        series_identity_id: seriesIdentity.id,
        season_number: 1,
        monitored: 1,
      }),
    ]);
    expect(await dbCtx.handle.db.selectFrom("episodes").selectAll().execute()).toEqual([
      expect.objectContaining({
        identity_id: episodeIdentity.id,
        series_identity_id: seriesIdentity.id,
        season_number: 1,
        episode_number: 1,
        title: "Pilot",
      }),
    ]);
    const reps = await dbCtx.handle.db.selectFrom("episode_representations").selectAll().execute();
    expect(reps).toEqual([
      expect.objectContaining({
        episode_identity_id: episodeIdentity.id,
        slot_key: "1080p",
        status: "filled",
      }),
    ]);
    const assets = await dbCtx.handle.db.selectFrom("file_assets").selectAll().execute();
    expect(assets).toHaveLength(1);
    expect(assets[0]!.path).toBe(seeded.mediaPath);
    expect(
      await dbCtx.handle.db.selectFrom("episode_representation_files").selectAll().execute()
    ).toEqual([{ representation_id: reps[0]!.id, file_asset_id: assets[0]!.id }]);
    expect(await dbCtx.handle.db.selectFrom("episode_file_mappings").selectAll().execute()).toEqual([
      { episode_identity_id: episodeIdentity.id, file_asset_id: assets[0]!.id },
    ]);
    expect(await dbCtx.handle.db.selectFrom("ownership_claims").selectAll().execute()).toEqual([
      expect.objectContaining({ owner_kind: "library", owner_ref: assets[0]!.id, active: 1 }),
    ]);
    const event = await dbCtx.handle.db
      .selectFrom("events")
      .selectAll()
      .where("type", "=", "recovery.series.reconstructed")
      .executeTakeFirstOrThrow();
    expect(event.payload).not.toContain(tmp);
    expect(JSON.parse(event.payload)).toMatchObject({
      seriesIdentityId: seriesIdentity.id,
      episodeIdentityId: episodeIdentity.id,
      mediaSha256: reviewed.json().mediaSha256,
      episodeNfoSha256: reviewed.json().episodeNfoSha256,
      seriesNfoSha256: reviewed.json().seriesNfoSha256,
      mediaBytesMutated: false,
    });
    expect(readFileSync(seeded.mediaPath)).toEqual(before);
  });

  it("allows preview in Observe but centrally denies apply", async () => {
    const seeded = await seedCandidate();
    await setObserve(true);
    const reviewed = await preview(seeded.selection);
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const applied = await applyReviewed(seeded.selection, reviewed.json().previewToken);
    expect(applied.statusCode, applied.body).toBe(503);
    expect(applied.json().code).toBe("EFFECT_DENIED");
    expect(await dbCtx.handle.db.selectFrom("media_identities").select("id").execute()).toEqual([]);
  });

  it("rejects a tvshow.nfo placed only inside a season folder", async () => {
    const seeded = await seedCandidate({ tvshowNfo: null });
    writeFileSync(path.join(path.dirname(seeded.mediaPath), "tvshow.nfo"), validSeriesNfo());
    const response = await preview(seeded.selection);
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().message).toContain("show directory directly below the Series root");
    expect(await dbCtx.handle.db.selectFrom("media_identities").select("id").execute()).toEqual([]);
  });

  it.each([
    ["missing tvshow.nfo", { tvshowNfo: null }],
    ["missing basename-matched episode NFO", { episodeNfo: null }],
    [
      "mismatched show title",
      { episodeNfo: validEpisodeNfo("Pilot", "Some Other Series", 1, 1) },
    ],
    [
      "invalid series provider identity",
      {
        tvshowNfo:
          "<tvshow><title>Authoritative Series</title><year>2024</year><uniqueid type=\"tvdb\">../1</uniqueid></tvshow>",
      },
    ],
    [
      "DTD/entity declaration",
      {
        tvshowNfo:
          "<!DOCTYPE tvshow [<!ENTITY xxe SYSTEM \"file:///secret\">]><tvshow><title>&xxe;</title><uniqueid type=\"tvdb\">1</uniqueid></tvshow>",
      },
    ],
  ])("fails closed on %s", async (_label, options) => {
    const seeded = await seedCandidate(options);
    const response = await preview(seeded.selection);
    expect(response.statusCode, response.body).toBe(409);
    expect(await dbCtx.handle.db.selectFrom("media_identities").select("id").execute()).toEqual([]);
  });

  it.each([
    ["oversized tvshow.nfo", { tvshowNfo: Buffer.alloc(256 * 1024 + 1, 0x20) }],
    ["oversized episode NFO", { episodeNfo: Buffer.alloc(256 * 1024 + 1, 0x20) }],
    ["invalid UTF-8 tvshow.nfo", { tvshowNfo: Buffer.from([0xc3, 0x28]) }],
    ["invalid UTF-8 episode NFO", { episodeNfo: Buffer.from([0xc3, 0x28]) }],
  ])("rejects %s", async (_label, options) => {
    const seeded = await seedCandidate(options);
    const response = await preview(seeded.selection);
    expect(response.statusCode, response.body).toBe(409);
    expect(await dbCtx.handle.db.selectFrom("media_identities").select("id").execute()).toEqual([]);
  });

  it("requires a Series profile slot whose registered root matches the selected runtime root", async () => {
    const seeded = await seedCandidate();
    expect((await preview({ ...seeded.selection, slotKey: "2160p" })).statusCode).toBe(409);

    const otherRootId = randomUUID();
    const now = nowIso();
    await dbCtx.handle.db
      .insertInto("root_folders")
      .values({
        id: otherRootId,
        domain: "series",
        path: path.join(tmp, "other-series"),
        label: "Other Series",
        created_at: now,
      })
      .execute();
    await dbCtx.handle.db
      .updateTable("representation_profiles")
      .set({
        slots: JSON.stringify([
          {
            key: "1080p",
            label: "1080p",
            qualityProfileId: null,
            rootFolderId: otherRootId,
            clientTag: null,
            required: true,
          },
        ]),
        updated_at: now,
      })
      .where("id", "=", seeded.profileId)
      .execute();

    const response = await preview(seeded.selection);
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().message).toContain("does not match the registered Series root");
  });

  it("fails closed when an authoritative Series provider identity already belongs to canonical state", async () => {
    const seeded = await seedCandidate();
    const identityId = randomUUID();
    const now = nowIso();
    await dbCtx.handle.db
      .insertInto("media_identities")
      .values({ id: identityId, kind: "series", created_at: now, updated_at: now })
      .execute();
    await dbCtx.handle.db
      .insertInto("external_aliases")
      .values({
        id: randomUUID(),
        identity_id: identityId,
        provider: "tvdb",
        namespace: "series",
        value: "12345",
        confidence: 1,
        verified_at: now,
        created_at: now,
      })
      .execute();

    const response = await preview(seeded.selection);
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().message).toContain("already registered");
    expect(await dbCtx.handle.db.selectFrom("series").select("identity_id").execute()).toEqual([]);
  });

  it("rejects a reviewed Series directory that becomes a symlink escape before apply", async () => {
    const seeded = await seedCandidate();
    const reviewed = await preview(seeded.selection);
    expect(reviewed.statusCode, reviewed.body).toBe(200);

    const originalShowDirectory = path.dirname(path.dirname(seeded.mediaPath));
    const parkedShowDirectory = path.join(tmp, "parked-series");
    const outsideShowDirectory = path.join(tmp, "outside-series");
    const outsideSeasonDirectory = path.join(outsideShowDirectory, "Season 01");
    renameSync(originalShowDirectory, parkedShowDirectory);
    mkdirSync(outsideSeasonDirectory, { recursive: true });
    writeFileSync(path.join(outsideShowDirectory, "tvshow.nfo"), validSeriesNfo());
    writeFileSync(path.join(outsideSeasonDirectory, "unhelpful-name.nfo"), validEpisodeNfo());
    writeFileSync(
      path.join(outsideSeasonDirectory, "unhelpful-name.mkv"),
      readFileSync(path.join(parkedShowDirectory, "Season 01", "unhelpful-name.mkv"))
    );
    symlinkSync(
      outsideShowDirectory,
      originalShowDirectory,
      process.platform === "win32" ? "junction" : "dir"
    );

    const response = await applyReviewed(seeded.selection, reviewed.json().previewToken);
    expect(response.statusCode, response.body).toBe(409);
    expect(response.body).not.toContain(outsideShowDirectory);
    expect(await dbCtx.handle.db.selectFrom("series").select("identity_id").execute()).toEqual([]);
  });

  for (const [label, selectPath] of [
    ["episode video", (seeded: Awaited<ReturnType<typeof seedCandidate>>) => seeded.mediaPath],
    [
      "basename-matched Episode NFO",
      (seeded: Awaited<ReturnType<typeof seedCandidate>>) => seeded.episodeNfoPath,
    ],
    [
      "Series tvshow.nfo",
      (seeded: Awaited<ReturnType<typeof seedCandidate>>) => seeded.seriesNfoPath,
    ],
  ] as const) {
    it(`rejects a lexical leaf symlink used as the ${label}`, async (context) => {
      const seeded = await seedCandidate();
      try {
        replaceWithFileSymlink(selectPath(seeded));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EPERM" || code === "EACCES") {
          context.skip();
          return;
        }
        throw error;
      }

      const response = await preview(seeded.selection);

      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().message).toContain("ordinary, non-symlink file");
      expect(await dbCtx.handle.db.selectFrom("series").select("identity_id").execute()).toEqual(
        []
      );
    });
  }

  it("rejects ambiguous tvshow.nfo evidence between the episode directory and root", async () => {
    const seeded = await seedCandidate();
    writeFileSync(path.join(path.dirname(seeded.mediaPath), "tvshow.nfo"), validSeriesNfo("99999"));

    const response = await preview(seeded.selection);

    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().message).toContain("exactly one authoritative tvshow.nfo");
    expect(await dbCtx.handle.db.selectFrom("series").select("identity_id").execute()).toEqual([]);
  });

  it.each(["preview", "apply"] as const)(
    "rejects %s when tvshow.nfo ambiguity appears during the full media hash",
    async (phase) => {
      const seeded = await seedCandidate();
      let previewToken: string | undefined;
      if (phase === "apply") {
        const reviewed = await preview(seeded.selection);
        expect(reviewed.statusCode, reviewed.body).toBe(200);
        previewToken = reviewed.json().previewToken as string;
      }
      contentSnapshotRace.arm(() => {
        writeFileSync(
          path.join(path.dirname(seeded.mediaPath), "tvshow.nfo"),
          validSeriesNfo("99999")
        );
      });

      const response =
        phase === "preview"
          ? await preview(seeded.selection)
          : await applyReviewed(seeded.selection, previewToken!);

      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().message).toContain("tvshow.nfo evidence changed while hashing");
      expect(await dbCtx.handle.db.selectFrom("series").select("identity_id").execute()).toEqual(
        []
      );
    }
  );

  it.each(["media", "episodeNfo", "seriesNfo"] as const)(
    "rejects %s drift after preview",
    async (kind) => {
      const seeded = await seedCandidate();
      const reviewed = await preview(seeded.selection);
      expect(reviewed.statusCode, reviewed.body).toBe(200);
      const target =
        kind === "media"
          ? seeded.mediaPath
          : kind === "episodeNfo"
            ? seeded.episodeNfoPath
            : seeded.seriesNfoPath;
      const bytes = readFileSync(target);
      const changed = Buffer.from(bytes);
      const index = Math.max(0, changed.length - 1);
      changed[index] = changed[index]! ^ 1;
      writeFileSync(target, changed);
      const response = await applyReviewed(seeded.selection, reviewed.json().previewToken);
      expect(response.statusCode, response.body).toBe(409);
      expect(await dbCtx.handle.db.selectFrom("series").select("identity_id").execute()).toEqual([]);
    }
  );

  it("rolls every canonical write back when the final audit insert fails", async () => {
    const seeded = await seedCandidate();
    const reviewed = await preview(seeded.selection);
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    await sql.raw(
      "create trigger fail_series_reconstruction_audit before insert on events " +
        "when new.type = 'recovery.series.reconstructed' begin " +
        "select raise(abort, 'forced audit failure'); end"
    ).execute(dbCtx.handle.db);

    const response = await applyReviewed(seeded.selection, reviewed.json().previewToken);
    expect(response.statusCode, response.body).toBe(409);
    for (const table of [
      "series",
      "seasons",
      "episodes",
      "episode_representations",
      "file_assets",
      "ownership_claims",
    ] as const)
      expect(await dbCtx.handle.db.selectFrom(table).selectAll().execute()).toEqual([]);
    expect(await dbCtx.handle.db.selectFrom("media_identities").selectAll().execute()).toEqual([]);
    expect(await dbCtx.handle.db.selectFrom("external_aliases").selectAll().execute()).toEqual([]);
  });

  it("makes identical concurrent apply and later retry deterministic and idempotent", async () => {
    const seeded = await seedCandidate();
    const reviewed = await preview(seeded.selection);
    const token = reviewed.json().previewToken;
    const concurrent = await Promise.all([
      applyReviewed(seeded.selection, token),
      applyReviewed(seeded.selection, token),
    ]);
    expect(concurrent.map((response) => response.statusCode)).toEqual([200, 200]);
    expect(concurrent.map((response) => response.json().status).sort()).toEqual([
      "already-reconstructed",
      "reconstructed",
    ]);
    const retry = await applyReviewed(seeded.selection, token);
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json().status).toBe("already-reconstructed");
    expect(await dbCtx.handle.db.selectFrom("series").select("identity_id").execute()).toHaveLength(1);
    expect(await dbCtx.handle.db.selectFrom("episodes").select("identity_id").execute()).toHaveLength(1);
  });

  it("rejects an idempotent retry when the reconstructed Series graph is tampered", async () => {
    const seeded = await seedCandidate();
    const reviewed = await preview(seeded.selection);
    const token = reviewed.json().previewToken;
    const first = await applyReviewed(seeded.selection, token);
    expect(first.statusCode, first.body).toBe(200);

    await dbCtx.handle.db.updateTable("episodes").set({ title: "Tampered" }).execute();

    const retry = await applyReviewed(seeded.selection, token);
    expect(retry.statusCode, retry.body).toBe(409);
    expect(retry.json().message).toContain("different evidence");
  });

  it("rejects an idempotent retry when its Series reconstruction audit payload is tampered", async () => {
    const seeded = await seedCandidate();
    const reviewed = await preview(seeded.selection);
    const token = reviewed.json().previewToken;
    const first = await applyReviewed(seeded.selection, token);
    expect(first.statusCode, first.body).toBe(200);

    const event = await dbCtx.handle.db
      .selectFrom("events")
      .select("id")
      .where("type", "=", "recovery.series.reconstructed")
      .executeTakeFirstOrThrow();
    await dbCtx.handle.db
      .updateTable("events")
      .set({ payload: "{" })
      .where("id", "=", event.id)
      .execute();

    const retry = await applyReviewed(seeded.selection, token);
    expect(retry.statusCode, retry.body).toBe(409);
    expect(retry.json().message).toContain("different evidence");
  });

  it("lets only one different physical file claim the same authoritative Series identity", async () => {
    const first = await seedCandidate({ showName: "First" });
    const second = await seedCandidate({
      showName: "Second",
      mediaBytes: "different episode bytes",
    });
    const firstPreview = await preview(first.selection);
    const secondPreview = await preview(second.selection);
    expect(firstPreview.statusCode, firstPreview.body).toBe(200);
    expect(secondPreview.statusCode, secondPreview.body).toBe(200);
    const attempts = await Promise.all([
      applyReviewed(first.selection, firstPreview.json().previewToken),
      applyReviewed(second.selection, secondPreview.json().previewToken),
    ]);
    expect(attempts.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    expect(await dbCtx.handle.db.selectFrom("series").select("identity_id").execute()).toHaveLength(1);
  });
});
