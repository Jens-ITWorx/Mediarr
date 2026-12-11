import { randomUUID } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, sql } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let library: string;
let cookie: string;

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-series-pack-"));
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
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

function seriesNfo(tvdb = "445566", title = "Pack Series", tmdb = "778899") {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<tvshow>",
    "  <title>" + title + "</title>",
    "  <year>2025</year>",
    '  <uniqueid type="tvdb" default="true">' + tvdb + "</uniqueid>",
    '  <uniqueid type="tmdb">' + tmdb + "</uniqueid>",
    "</tvshow>",
  ].join("\n");
}

function episodeNfo(
  episode: number,
  options: { season?: number; title?: string; showTitle?: string } = {}
) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<episodedetails>",
    "  <title>" + (options.title ?? "Episode " + episode) + "</title>",
    "  <showtitle>" + (options.showTitle ?? "Pack Series") + "</showtitle>",
    "  <season>" + String(options.season ?? 1) + "</season>",
    "  <episode>" + String(episode) + "</episode>",
    "</episodedetails>",
  ].join("\n");
}

async function ensurePlacement() {
  const now = nowIso();
  let root = await dbCtx.handle.db
    .selectFrom("root_folders")
    .select("id")
    .where("domain", "=", "series")
    .where("path", "=", library)
    .executeTakeFirst();
  if (!root) {
    root = { id: randomUUID() };
    await dbCtx.handle.db
      .insertInto("root_folders")
      .values({ id: root.id, domain: "series", path: library, label: "Series", created_at: now })
      .execute();
  }
  let profile = await dbCtx.handle.db
    .selectFrom("representation_profiles")
    .select("id")
    .where("domain", "=", "series")
    .where("name", "=", "Pack HD")
    .executeTakeFirst();
  if (!profile) {
    profile = { id: randomUUID() };
    await dbCtx.handle.db
      .insertInto("representation_profiles")
      .values({
        id: profile.id,
        name: "Pack HD",
        domain: "series",
        slots: JSON.stringify([
          {
            key: "1080p",
            label: "1080p",
            qualityProfileId: null,
            rootFolderId: root.id,
            clientTag: null,
            required: true,
          },
        ]),
        is_default: 0,
        created_at: now,
        updated_at: now,
      })
      .execute();
  }
  return { rootFolderId: root.id, profileId: profile.id };
}

async function scanCandidates(paths: string[]) {
  const scan = await app.inject({
    method: "GET",
    url: "/api/v1/recovery/video/scan?rootId=library%3Aseries&limit=250",
    headers: { cookie },
  });
  expect(scan.statusCode, scan.body).toBe(200);
  const candidates = scan.json<{
    candidates: Array<{ id: string; relativePath: string; domain: string }>;
  }>().candidates;
  return paths.map((mediaPath) => {
    const relativePath = path.relative(library, mediaPath).split(path.sep).join("/");
    const candidate = candidates.find((entry) => entry.relativePath === relativePath);
    expect(candidate).toBeDefined();
    expect(candidate!.domain).toBe("series");
    return { relativePath, candidateId: candidate!.id };
  });
}

async function seedPack(
  count = 3,
  options: {
    showName?: string;
    seasonDir?: string;
    seasonForIndex?: (index: number) => number;
    episodeForIndex?: (index: number) => number;
    tvdb?: string;
    tmdb?: string;
    title?: string;
  } = {}
) {
  const showName = options.showName ?? "Opaque Pack Show";
  const showDir = path.join(library, showName);
  const seasonDir = path.join(showDir, options.seasonDir ?? "Season 01");
  mkdirSync(seasonDir, { recursive: true });
  writeFileSync(
    path.join(showDir, "tvshow.nfo"),
    seriesNfo(options.tvdb, options.title, options.tmdb)
  );

  const mediaPaths: string[] = [];
  for (let index = 1; index <= count; index += 1) {
    const season = options.seasonForIndex?.(index) ?? 1;
    const itemSeasonDir = options.seasonForIndex
      ? path.join(showDir, "Season " + String(season).padStart(2, "0"))
      : seasonDir;
    mkdirSync(itemSeasonDir, { recursive: true });
    const mediaPath = path.join(itemSeasonDir, "opaque-" + index + ".mkv");
    writeFileSync(mediaPath, "episode-media-" + index);
    writeFileSync(
      path.join(itemSeasonDir, "opaque-" + index + ".nfo"),
      episodeNfo(options.episodeForIndex?.(index) ?? index, {
        season,
        title: "Episode " + index,
        showTitle: options.title ?? "Pack Series",
      })
    );
    mediaPaths.push(mediaPath);
  }
  const placement = await ensurePlacement();
  const candidates = await scanCandidates(mediaPaths);
  return {
    showDir,
    seasonDir,
    mediaPaths,
    ...placement,
    selection: {
      rootId: "library:series",
      candidates,
      representationProfileId: placement.profileId,
      slotKey: "1080p",
    },
  };
}

async function preview(selection: Awaited<ReturnType<typeof seedPack>>["selection"]) {
  return app.inject({
    method: "POST",
    url: "/api/v1/recovery/video/reconstruct-series-pack/preview",
    headers: { cookie },
    payload: selection,
  });
}

async function applyReviewed(
  selection: Awaited<ReturnType<typeof seedPack>>["selection"],
  previewToken: string
) {
  return app.inject({
    method: "POST",
    url: "/api/v1/recovery/video/reconstruct-series-pack/apply",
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

describe("bounded Series multi-season pack reconstruction", () => {
  it.each([false, true])("preserves recovery admission and idempotence (profile missing before apply: %s)", async (missingBeforeApply) => {
    const seeded = await seedPack(3);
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
    const paths = seeded.mediaPaths;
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

  it("previews 2-20 explicit files as one deterministic Series pack", async () => {
    const seeded = await seedPack(3);
    const response = await preview({
      ...seeded.selection,
      candidates: [...seeded.selection.candidates].reverse(),
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      status: "ready",
      identity: {
        title: "Pack Series",
        year: 2025,
        aliases: [
          { provider: "tvdb", namespace: "series", value: "445566" },
          { provider: "tmdb", namespace: "series", value: "778899" },
        ],
      },
      seasonNumber: 1,
      seasonNumbers: [1],
      selection: {
        representationProfileId: seeded.profileId,
        slotKey: "1080p",
        rootFolderId: seeded.rootFolderId,
      },
      source: {
        rootId: "library:series",
        seriesNfoRelativePath: "Opaque Pack Show/tvshow.nfo",
      },
      mediaBytesMutated: false,
    });
    const body = response.json();
    expect(body.items).toHaveLength(3);
    expect(body.items.map((item: { episode: { episodeNumber: number } }) => item.episode.episodeNumber))
      .toEqual([1, 2, 3]);
    for (const item of body.items) {
      expect(item.mediaSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(item.episodeNfoSha256).toMatch(/^[a-f0-9]{64}$/);
    }
    expect(body.seriesNfoSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(body.previewToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(response.body).not.toContain(tmp);
  });

  it("atomically creates one Series, one season and one complete representation graph per episode", async () => {
    const seeded = await seedPack(3);
    const reviewed = await preview(seeded.selection);
    expect(reviewed.statusCode, reviewed.body).toBe(200);

    const response = await applyReviewed(seeded.selection, reviewed.json().previewToken);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().status).toBe("reconstructed");
    expect(response.json().items).toHaveLength(3);
    expect(response.json().mediaBytesMutated).toBe(false);

    expect(await dbCtx.handle.db.selectFrom("series").selectAll().execute()).toHaveLength(1);
    expect(await dbCtx.handle.db.selectFrom("seasons").selectAll().execute()).toHaveLength(1);
    expect(await dbCtx.handle.db.selectFrom("episodes").selectAll().execute()).toHaveLength(3);
    expect(
      await dbCtx.handle.db.selectFrom("episode_representations").selectAll().execute()
    ).toHaveLength(3);
    expect(await dbCtx.handle.db.selectFrom("file_assets").selectAll().execute()).toHaveLength(3);
    expect(
      await dbCtx.handle.db.selectFrom("episode_representation_files").selectAll().execute()
    ).toHaveLength(3);
    expect(
      await dbCtx.handle.db.selectFrom("episode_file_mappings").selectAll().execute()
    ).toHaveLength(3);
    expect(await dbCtx.handle.db.selectFrom("ownership_claims").selectAll().execute()).toHaveLength(3);

    const identities = await dbCtx.handle.db.selectFrom("media_identities").select("kind").execute();
    expect(identities.filter((entry) => entry.kind === "series")).toHaveLength(1);
    expect(identities.filter((entry) => entry.kind === "episode")).toHaveLength(3);

    const event = await dbCtx.handle.db
      .selectFrom("events")
      .selectAll()
      .where("type", "=", "recovery.series.pack.reconstructed")
      .executeTakeFirstOrThrow();
    const payload = JSON.parse(event.payload);
    expect(payload.version).toBe(1);
    expect(payload.seasonNumber).toBe(1);
    expect(payload.items).toHaveLength(3);
    expect(payload.mediaBytesMutated).toBe(false);
    expect(event.payload).not.toContain(tmp);
  });

  it("allows pack preview in Observe but centrally denies pack apply", async () => {
    const seeded = await seedPack(2);
    await setObserve(true);
    const reviewed = await preview(seeded.selection);
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const response = await applyReviewed(seeded.selection, reviewed.json().previewToken);
    expect(response.statusCode, response.body).toBe(503);
    expect(response.json().code).toBe("EFFECT_DENIED");
    expect(await dbCtx.handle.db.selectFrom("series").select("identity_id").execute()).toEqual([]);
  });

  it("rejects a one-item or over-20-item pack at the route boundary", async () => {
    const seeded = await seedPack(2);
    const one = await app.inject({
      method: "POST",
      url: "/api/v1/recovery/video/reconstruct-series-pack/preview",
      headers: { cookie },
      payload: { ...seeded.selection, candidates: seeded.selection.candidates.slice(0, 1) },
    });
    expect(one.statusCode).toBe(400);

    const over = Array.from({ length: 21 }, (_, index) => ({
      relativePath: "show/e" + index + ".mkv",
      candidateId: "candidate-" + String(index).padStart(20, "0"),
    }));
    const tooMany = await app.inject({
      method: "POST",
      url: "/api/v1/recovery/video/reconstruct-series-pack/preview",
      headers: { cookie },
      payload: { ...seeded.selection, candidates: over },
    });
    expect(tooMany.statusCode).toBe(400);
  });

  it("atomically reconstructs a cross-season pack and rejects duplicate coordinates", async () => {
    const mixed = await seedPack(3, {
      seasonForIndex: (index) => (index === 3 ? 2 : 1),
    });
    const mixedResponse = await preview(mixed.selection);
    expect(mixedResponse.statusCode, mixedResponse.body).toBe(200);
    const reviewed = mixedResponse.json();
    expect(reviewed.seasonNumber).toBeNull();
    expect(reviewed.seasonNumbers).toEqual([1, 2]);
    expect(
      reviewed.items.map((item: { episode: { seasonNumber: number; episodeNumber: number } }) => [
        item.episode.seasonNumber,
        item.episode.episodeNumber,
      ])
    ).toEqual([
      [1, 1],
      [1, 2],
      [2, 3],
    ]);

    const applied = await applyReviewed(mixed.selection, reviewed.previewToken);
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json()).toMatchObject({
      status: "reconstructed",
      seasonNumber: null,
      seasonNumbers: [1, 2],
      mediaBytesMutated: false,
    });
    const seasons = await dbCtx.handle.db
      .selectFrom("seasons")
      .select(["season_number", "monitored"])
      .orderBy("season_number")
      .execute();
    expect(seasons).toEqual([
      { season_number: 1, monitored: 1 },
      { season_number: 2, monitored: 1 },
    ]);
    const event = await dbCtx.handle.db
      .selectFrom("events")
      .select("payload")
      .where("type", "=", "recovery.series.pack.reconstructed")
      .executeTakeFirstOrThrow();
    const payload = JSON.parse(event.payload);
    expect(payload.version).toBe(2);
    expect(payload.seasonNumber).toBeNull();
    expect(payload.seasonNumbers).toEqual([1, 2]);
    expect(payload.seasons).toHaveLength(2);

    const retry = await applyReviewed(mixed.selection, reviewed.previewToken);
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json()).toMatchObject({
      status: "already-reconstructed",
      seasonNumber: null,
      seasonNumbers: [1, 2],
      mediaBytesMutated: false,
    });
    expect(
      await dbCtx.handle.db
        .selectFrom("events")
        .select("id")
        .where("type", "=", "recovery.series.pack.reconstructed")
        .execute()
    ).toHaveLength(1);

    const duplicate = await seedPack(3, {
      showName: "Duplicate Coordinates",
      tvdb: "445577",
      tmdb: "778811",
      title: "Duplicate Coordinate Series",
      episodeForIndex: (index) => (index === 3 ? 2 : index),
    });
    const duplicateResponse = await preview(duplicate.selection);
    expect(duplicateResponse.statusCode, duplicateResponse.body).toBe(409);
    expect(duplicateResponse.json().message).toContain("coordinates must be unique");
  });

  it("rejects candidates from different authoritative Series identities", async () => {
    const first = await seedPack(2, { showName: "First Pack" });
    const second = await seedPack(2, {
      showName: "Second Pack",
      tvdb: "998877",
      title: "Different Series",
    });
    const response = await preview({
      ...first.selection,
      candidates: [first.selection.candidates[0]!, second.selection.candidates[0]!],
    });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().message).toContain("same authoritative tvshow.nfo");
  });

  it("rejects two paths that resolve to the same physical media file", async () => {
    const seeded = await seedPack(2);
    rmSync(seeded.mediaPaths[1]!);
    linkSync(seeded.mediaPaths[0]!, seeded.mediaPaths[1]!);
    const candidates = await scanCandidates(seeded.mediaPaths);
    const response = await preview({ ...seeded.selection, candidates });
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().message).toContain("distinct physical media files");
  });

  it("rejects apply when a selected media file gains another hardlink after preview", async () => {
    const seeded = await seedPack(2);
    const reviewed = await preview(seeded.selection);
    expect(reviewed.statusCode, reviewed.body).toBe(200);

    linkSync(seeded.mediaPaths[0]!, seeded.mediaPaths[0]! + ".additional-holder");
    const response = await applyReviewed(
      seeded.selection,
      reviewed.json<{ previewToken: string }>().previewToken
    );

    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().message).toContain("evidence changed");
    expect(await dbCtx.handle.db.selectFrom("series").select("identity_id").execute()).toEqual([]);
  });

  it.each(["media", "episodeNfo", "seriesNfo"] as const)(
    "rejects %s drift after preview",
    async (kind) => {
      const seeded = await seedPack(3);
      const reviewed = await preview(seeded.selection);
      expect(reviewed.statusCode, reviewed.body).toBe(200);
      const target =
        kind === "media"
          ? seeded.mediaPaths[1]!
          : kind === "episodeNfo"
            ? path.join(seeded.seasonDir, "opaque-2.nfo")
            : path.join(seeded.showDir, "tvshow.nfo");
      const before = readFileSync(target);
      const changed = Buffer.from(before);
      changed[Math.max(0, changed.length - 1)] = changed[Math.max(0, changed.length - 1)]! ^ 1;
      writeFileSync(target, changed);

      const response = await applyReviewed(seeded.selection, reviewed.json().previewToken);
      expect(response.statusCode, response.body).toBe(409);
      expect(await dbCtx.handle.db.selectFrom("series").select("identity_id").execute()).toEqual([]);
    }
  );

  it("rolls the entire cross-season pack back when the final audit write fails", async () => {
    const seeded = await seedPack(3, {
      seasonForIndex: (index) => (index === 3 ? 2 : 1),
    });
    const reviewed = await preview(seeded.selection);
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    await sql.raw(
      "create trigger fail_series_pack_audit before insert on events " +
        "when new.type = 'recovery.series.pack.reconstructed' begin " +
        "select raise(abort, 'forced pack audit failure'); end"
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

  it("makes concurrent identical pack apply and later retry deterministic and idempotent", async () => {
    const seeded = await seedPack(3);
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
    expect(await dbCtx.handle.db.selectFrom("episodes").select("identity_id").execute()).toHaveLength(3);
  });

  it("rejects an idempotent retry after any pack episode graph is tampered", async () => {
    const seeded = await seedPack(3);
    const reviewed = await preview(seeded.selection);
    const token = reviewed.json().previewToken;
    expect((await applyReviewed(seeded.selection, token)).statusCode).toBe(200);

    const episode = await dbCtx.handle.db
      .selectFrom("episodes")
      .select("identity_id")
      .orderBy("episode_number")
      .executeTakeFirstOrThrow();
    await dbCtx.handle.db
      .updateTable("episodes")
      .set({ title: "Tampered" })
      .where("identity_id", "=", episode.identity_id)
      .execute();

    const retry = await applyReviewed(seeded.selection, token);
    expect(retry.statusCode, retry.body).toBe(409);
    expect(retry.json().message).toContain("different evidence");
  });

  it("accepts the bounded maximum of 20 explicit episodes", async () => {
    const seeded = await seedPack(20, { showName: "Twenty Episodes" });
    const response = await preview(seeded.selection);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().items).toHaveLength(20);
  });
});
