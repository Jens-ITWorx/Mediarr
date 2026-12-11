import { randomUUID } from "node:crypto";
import { writeFile, readFile, rename } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { loadConfig } from "@mediarr/config";
import {
  MovieRepository,
  SeriesRepository,
  EpisodeRepresentationRepository,
  RepresentationProfileRepository,
} from "@mediarr/domain";
import {
  readWatchedDownsizeSettings,
  saveWatchedDownsizeSettings,
  watchedDownsizeProposals,
  reviewWatchedDownsize,
  assertWatchedDownsizeCurrent,
} from "./watchedDownsize.js";
import { createWatchedDownsizeFixture } from "./watched-downsize/testing.js";
import { buildApp } from "../app.js";
import { createRuntime } from "./runtime.js";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
const authorize = async () => {};
async function fixture() {
  const value = await createWatchedDownsizeFixture();
  cleanups.push(value.cleanup);
  return value;
}

it("FE013 opt-in proposes a watched source, keeps it through missing-target search, and accepts only an actually imported smaller current copy", async () => {
  const f = await fixture();
  expect(f.initial).toMatchObject({ enabled: false, automaticDeletion: false });
  expect((await watchedDownsizeProposals(f.db, f.profileId, false)).proposals).toEqual([]);
  await f.enable();
  await expect(f.enable()).rejects.toThrow("changed");
  const page = await watchedDownsizeProposals(f.db, f.profileId, false);
  expect(page.proposals[0]).toMatchObject({
    sourceRepresentationId: f.sourceRepresentationId,
    targetSlotKey: "small",
    state: "requires-current-review",
  });
  const missing = await reviewWatchedDownsize(
    f.db,
    f.roots,
    f.profileId,
    f.sourceRepresentationId,
    false
  );
  expect(missing).toMatchObject({
    view: {
      state: "needs-target",
      search: { resourceRef: `movie:${f.movieId}`, representationSlotKey: "small" },
    },
    proof: null,
  });
  const before = await readFile(f.sourcePath);
  await f.importTarget();
  const ready = await reviewWatchedDownsize(
    f.db,
    f.roots,
    f.profileId,
    f.sourceRepresentationId,
    false
  );
  expect(ready.view).toMatchObject({
    state: "ready-to-review-retirement",
    immediateFreedBytes: 0,
    copySizeReductionBytes: before.length - Buffer.byteLength("smaller-inert-payload"),
  });
  expect(ready.proof).not.toBeNull();
  expect(JSON.stringify(ready.view)).not.toContain(f.dir);
  await assertWatchedDownsizeCurrent(f.db, f.roots, ready.proof);
  await expect(assertWatchedDownsizeCurrent(f.db, [], ready.proof)).rejects.toThrow(
    "registered root"
  );
  expect(await readFile(f.sourcePath)).toEqual(before);
  await rename(f.targetPath, path.join(f.dir, "retained-target.mkv"));
  await writeFile(f.targetPath, "different target object");
  await expect(assertWatchedDownsizeCurrent(f.db, f.roots, ready.proof)).rejects.toThrow(
    /changed|analysis/
  );
  expect(await readFile(f.sourcePath)).toEqual(before);
});

it("FE013 never lets one current played server mask another enabled stale/unplayed state", async () => {
  const f = await fixture();
  await f.enable();
  await f.importTarget();
  const at = nowIso(),
    integration = randomUUID();
  await f.db
    .insertInto("integrations")
    .values({
      id: integration,
      kind: "jellyfin",
      name: "Second",
      settings: "{}",
      enabled: 1,
      last_health: null,
      last_health_at: null,
      created_at: at,
      updated_at: at,
    })
    .execute();
  await f.db
    .insertInto("media_server_play_states")
    .values({
      integration_id: integration,
      file_asset_id: f.sourceAsset.id,
      played: 0,
      last_played_at: null,
      observed_at: at,
      file_size_bytes: 1,
      file_mtime: null,
    })
    .execute();
  await expect(
    reviewWatchedDownsize(f.db, f.roots, f.profileId, f.sourceRepresentationId, false)
  ).rejects.toThrow("watch evidence");
  expect(await readFile(f.sourcePath)).toHaveLength(600);
});

it("FE013 handles a canonical Series episode and refuses a multi-episode original instead of partially retiring it", async () => {
  const f = await fixture(),
    db = f.db;
  await db
    .deleteFrom("movie_representation_files")
    .where("file_asset_id", "=", f.sourceAsset.id)
    .execute();
  await db
    .deleteFrom("movie_edition_files")
    .where("file_asset_id", "=", f.sourceAsset.id)
    .execute();
  await db
    .updateTable("representation_profiles")
    .set({ domain: "series" })
    .where("id", "=", f.profileId)
    .execute();
  const setup = await new RepresentationProfileRepository(db).get(f.profileId),
    sourceSlot = setup!.slots.find((slot) => slot.key === "uhd")!,
    targetSlot = setup!.slots.find((slot) => slot.key === "small")!;
  await db
    .updateTable("root_folders")
    .set({ domain: "series" })
    .where("id", "=", sourceSlot.rootFolderId!)
    .execute();
  const roots = f.roots.map((root) => ({ ...root, domain: "series" })),
    series = new SeriesRepository(db),
    seriesId = await series.create({ title: "Disposable Series", year: 2020 });
  await series.addSeason(seriesId, 1);
  const episode = await series.addEpisode(seriesId, {
    seasonNumber: 1,
    episodeNumber: 1,
    title: "First",
    airDate: "2020-01-01",
  });
  const sibling = await series.addEpisode(seriesId, {
    seasonNumber: 1,
    episodeNumber: 2,
    title: "Second",
    airDate: "2020-01-02",
  });
  await db
    .updateTable("series")
    .set({ representation_profile_id: f.profileId })
    .where("identity_id", "=", seriesId)
    .execute();
  const reps = new EpisodeRepresentationRepository(db),
    source = await reps.ensureSlot({
      episodeIdentityId: episode,
      slotKey: "uhd",
      rootFolderId: sourceSlot.rootFolderId,
      qualityProfileId: sourceSlot.qualityProfileId,
      monitored: true,
    });
  const target = await reps.ensureSlot({
    episodeIdentityId: episode,
    slotKey: "small",
    rootFolderId: targetSlot.rootFolderId,
    qualityProfileId: targetSlot.qualityProfileId,
    monitored: true,
  });
  await series.mapFileToEpisodes(f.sourceAsset.id, [episode]);
  await reps.attachFile(source, f.sourceAsset.id);
  const settings = await readWatchedDownsizeSettings(db, f.profileId);
  await saveWatchedDownsizeSettings(
    db,
    f.profileId,
    {
      enabled: true,
      sourceSlotKey: "uhd",
      targetSlotKey: "small",
      expectedRevision: settings.revision,
    },
    authorize
  );
  await f.importTarget({
    resourceRef: `episode:${episode}`,
    targetRepresentationId: target,
    attach: async (assetId) => {
      await series.mapFileToEpisodes(assetId, [episode]);
      await reps.attachFile(target, assetId);
    },
  });
  const ready = await reviewWatchedDownsize(db, roots, f.profileId, source, false);
  expect(ready.view).toMatchObject({
    resourceRef: `episode:${episode}`,
    state: "ready-to-review-retirement",
  });
  await assertWatchedDownsizeCurrent(db, roots, ready.proof);
  await series.mapFileToEpisodes(f.sourceAsset.id, [sibling]);
  await expect(assertWatchedDownsizeCurrent(db, roots, ready.proof)).rejects.toThrow(
    "canonical owners"
  );
  expect(await readFile(f.sourcePath)).toHaveLength(600);
});

it("FE013 rejects imported-status-only evidence, additional canonical owners, and target disappearance during recovery proof", async () => {
  const f = await fixture();
  await f.enable();
  const target = await f.importTarget();
  const ready = await reviewWatchedDownsize(
    f.db,
    f.roots,
    f.profileId,
    f.sourceRepresentationId,
    false
  );
  const receipts = await f.db
    .selectFrom("video_file_release_claims")
    .selectAll()
    .where("file_asset_id", "=", target.asset.id)
    .execute();
  await f.db
    .deleteFrom("video_file_release_claims")
    .where("file_asset_id", "=", target.asset.id)
    .execute();
  await expect(
    reviewWatchedDownsize(f.db, f.roots, f.profileId, f.sourceRepresentationId, false)
  ).rejects.toThrow("successful import");
  await f.db.insertInto("video_file_release_claims").values(receipts).execute();
  const claim = await f.db
    .selectFrom("ownership_claims")
    .selectAll()
    .where("owner_kind", "=", "library")
    .where("owner_ref", "=", target.asset.id)
    .where("active", "=", 1)
    .executeTakeFirstOrThrow();
  const heldClaimId = randomUUID();
  await f.db
    .insertInto("ownership_claims")
    .values({
      ...claim,
      id: heldClaimId,
      owner_kind: "torrent",
      owner_ref: "fixture-seeding-owner",
    })
    .execute();
  await expect(assertWatchedDownsizeCurrent(f.db, f.roots, ready.proof)).rejects.toThrow(
    "ownership"
  );
  await f.db.deleteFrom("ownership_claims").where("id", "=", heldClaimId).execute();
  const movies = new MovieRepository(f.db),
    other = await movies.create({ title: "Another canonical owner", status: "released" });
  await movies.attachFile((await movies.get(other))!.editions[0]!.id, target.asset.id);
  await expect(assertWatchedDownsizeCurrent(f.db, f.roots, ready.proof)).rejects.toThrow(
    "canonical owners"
  );
  await f.db
    .deleteFrom("movie_edition_files")
    .where("edition_id", "=", (await movies.get(other))!.editions[0]!.id)
    .execute();
  await assertWatchedDownsizeCurrent(f.db, f.roots, ready.proof, { targetOnly: true });
  await rename(f.targetPath, path.join(f.dir, "gone-for-recovery.mkv"));
  await expect(
    assertWatchedDownsizeCurrent(f.db, f.roots, ready.proof, { targetOnly: true })
  ).rejects.toThrow();
  expect(await readFile(f.sourcePath)).toHaveLength(600);
});

it("FE013 actual API requires current admin/CAS, keeps preview read-only in Observe, and queues only a server-proven confirmed pair", async () => {
  const f = await fixture(),
    runtime = createRuntime(f.db, {
      dataDir: f.dir,
      libraryRoots: { movie: f.roots[0]!.path, series: path.join(f.dir, "unused-series") },
    });
  const app = await buildApp({
    config: loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: f.dir,
      MEDIARR_LOG_LEVEL: "error",
    }),
    dbHandle: f.dbHandle,
    runtime,
  });
  try {
    const url = `/api/v1/video/watched-downsize/${f.profileId}`;
    expect((await app.inject({ url })).statusCode).toBe(401);
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "downsize-admin", password: "correct-horse-battery" },
    });
    const headers = {
      cookie: `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`,
    };
    // Explicit Observe fixture: migration 0319 initializes fresh databases in normal mode.
    await runtime.mode.setObserve(true);
    const initial = await app.inject({ url, headers });
    expect(initial.statusCode, initial.body).toBe(200);
    const payload = {
      enabled: true,
      sourceSlotKey: "uhd",
      targetSlotKey: "small",
      expectedRevision: initial.json().revision,
    };
    expect((await app.inject({ method: "PUT", url, headers, payload })).statusCode).toBe(503);
    const mode = async (value: string) => {
      for (const [key, setting] of [
        ["runtime.denyAllSideEffects", value],
        ["runtime.mode", "normal"],
      ])
        await f.db
          .insertInto("app_settings")
          .values({ key: key!, value: setting!, updated_at: nowIso() })
          .onConflict((oc) => oc.column("key").doUpdateSet({ value: setting! }))
          .execute();
    };
    await mode("0");
    const saved = await app.inject({ method: "PUT", url, headers, payload });
    expect(saved.statusCode, saved.body).toBe(200);
    expect((await app.inject({ method: "PUT", url, headers, payload })).statusCode).toBe(409);
    const list = await app.inject({ url: `${url}/proposals`, headers });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().proposals[0].sourceRepresentationId).toBe(f.sourceRepresentationId);
    const previewUrl = `${url}/${f.sourceRepresentationId}/preview`,
      retireUrl = `${url}/${f.sourceRepresentationId}/retire`;
    await mode("1");
    const missing = await app.inject({ method: "POST", url: previewUrl, headers, payload: {} });
    expect(missing.statusCode, missing.body).toBe(200);
    expect(missing.json().state).toBe("needs-target");
    expect(missing.body).not.toContain(f.dir);
    expect(missing.json()).not.toHaveProperty("proof");
    await mode("0");
    await f.importTarget();
    const ready = await app.inject({ method: "POST", url: previewUrl, headers, payload: {} });
    expect(ready.statusCode, ready.body).toBe(200);
    expect(ready.json().state).toBe("ready-to-review-retirement");
    expect(ready.json().sourceFile).toMatchObject({
      fileAssetId: f.sourceAsset.id,
      fileName: "source-claim.mkv",
      width: 3840,
      height: 2160,
    });
    const confirm = { expectedRevision: ready.json().revision };
    await mode("1");
    expect(
      (await app.inject({ method: "POST", url: retireUrl, headers, payload: confirm })).statusCode
    ).toBe(503);
    await mode("0");
    expect(
      (
        await app.inject({
          method: "POST",
          url: retireUrl,
          headers,
          payload: { expectedRevision: "0".repeat(64) },
        })
      ).statusCode
    ).toBe(409);
    const queued = await app.inject({ method: "POST", url: retireUrl, headers, payload: confirm });
    expect(queued.statusCode, queued.body).toBe(202);
    const job = await f.db
      .selectFrom("jobs")
      .select(["payload", "actor_user_id"])
      .where("id", "=", queued.json().jobId)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(job.payload).watchedDownsize).toMatchObject({
      sourceFileAssetId: f.sourceAsset.id,
      profileId: f.profileId,
    });
    expect(job.actor_user_id).toBeTruthy();
    await f.db
      .updateTable("users")
      .set({ role: "user" })
      .where("username", "=", "downsize-admin")
      .execute();
    expect((await app.inject({ url, headers })).statusCode).toBe(403);
    expect(
      (await app.inject({ method: "POST", url: previewUrl, headers, payload: {} })).statusCode
    ).toBe(403);
    expect(
      (await app.inject({ method: "POST", url: retireUrl, headers, payload: confirm })).statusCode
    ).toBe(403);
    expect(await readFile(f.sourcePath)).toHaveLength(600);
  } finally {
    await app.close();
    await runtime.stop();
  }
});
