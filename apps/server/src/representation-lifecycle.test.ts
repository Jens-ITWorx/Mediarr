import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TdarrClient, MediaServerClient } from "@mediarr/integrations";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  MovieRepository,
  MovieRepresentationRepository,
  RepresentationProfileRepository,
  normalizeRepresentationLifecycle,
} from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import {
  representationProfileForecast,
  postImportHandoffPaths,
  resolveFileRepresentationLifecycle,
} from "./services/representationLifecycle.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function dbContext(): Promise<TestDbContext> {
  const ctx = await createSqliteTestDb();
  cleanups.push(() => ctx.cleanup());
  return ctx;
}

describe("representation lifecycle policy", () => {
  it("rechecks queued publishing against revoked slot policy while retaining the Observe delivery gate", async () => {
    const ctx = await dbContext();
    const db = ctx.handle.db;
    const profiles = new RepresentationProfileRepository(db);
    const slot = {
      key: "1080p",
      label: "HD",
      qualityProfileId: null,
      rootFolderId: null,
      clientTag: "hd",
      required: true,
      lifecycle: normalizeRepresentationLifecycle(),
    };
    const profileId = await profiles.create({ name: "Publishing", domain: "movie", slots: [slot] });
    const movies = new MovieRepository(db);
    const movieId = await movies.create({ title: "Queued publishing", year: 2026 });
    await db
      .updateTable("movies")
      .set({ representation_profile_id: profileId })
      .where("identity_id", "=", movieId)
      .execute();
    const movie = await movies.get(movieId);
    const reps = new MovieRepresentationRepository(db);
    const repId = await reps.ensureSlot({
      editionId: movie!.editions[0]!.id,
      slotKey: slot.key,
      monitored: true,
    });
    const fileId = randomUUID();
    const filePath = "/library/queued-hd.mkv";
    const now = nowIso();
    await db
      .insertInto("file_assets")
      .values({
        id: fileId,
        path: filePath,
        size_bytes: 100,
        mtime: null,
        media_info: null,
        discovered_at: now,
        verified_at: now,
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
    await reps.attachFile(repId, fileId);
    for (const kind of ["tdarr", "plex"] as const)
      await db
        .insertInto("integrations")
        .values({
          id: kind,
          kind,
          name: kind,
          settings: JSON.stringify({
            url: "http://fixture.invalid",
            ...(kind === "plex"
              ? {
                  pathMappings: [{ mediarrPath: "/library", serverPath: "/plex/Movies" }],
                }
              : {}),
          }),
          enabled: 1,
          last_health: null,
          last_health_at: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
    const runtime = createRuntime(db, { pollMs: 25 });
    cleanups.push(() => runtime.stop());
    const tdarr = vi.spyOn(TdarrClient.prototype, "requestScan").mockResolvedValue();
    const mediaServer = vi
      .spyOn(MediaServerClient.prototype, "refreshPath")
      .mockResolvedValue({ refreshed: filePath });
    cleanups.push(() => {
      tdarr.mockRestore();
      mediaServer.mockRestore();
    });
    const enqueue = async () => {
      await runtime.outbox.enqueue("tdarr.scan", { integrationId: "tdarr", paths: [filePath] });
      await runtime.outbox.enqueue("mediaserver.refresh", {
        integrationId: "plex",
        paths: [filePath],
      });
    };
    await enqueue();
    await runtime.mode.setObserve(true);
    await runtime.outbox.dispatchOnce();
    expect(tdarr).not.toHaveBeenCalled();
    expect(mediaServer).not.toHaveBeenCalled();
    await profiles.update(profileId, {
      slots: [
        {
          ...slot,
          lifecycle: { ...slot.lifecycle, publishToTdarr: false, publishToMediaServer: false },
        },
      ],
    });
    await runtime.mode.setObserve(false);
    await runtime.outbox.dispatchOnce();
    expect(tdarr).not.toHaveBeenCalled();
    expect(mediaServer).not.toHaveBeenCalled();
    expect(
      (
        await db
          .selectFrom("file_assets")
          .select("post_processing_until")
          .where("id", "=", fileId)
          .executeTakeFirstOrThrow()
      ).post_processing_until
    ).toBeNull();
    // Positive control: identical runtime deliverers still publish explicitly allowed paths.
    await profiles.update(profileId, { slots: [slot] });
    await enqueue();
    await runtime.outbox.dispatchOnce();
    expect(tdarr).toHaveBeenCalledWith([filePath]);
    expect(mediaServer).toHaveBeenCalledWith("/plex/Movies");
  });

  it("publishes each version of a multi-version movie by its own slot policy (TODO 44)", async () => {
    const ctx = await dbContext();
    const db = ctx.handle.db;
    const base = {
      qualityProfileId: null,
      rootFolderId: null,
      clientTag: null,
      required: true,
    };
    const profileId = await new RepresentationProfileRepository(db).create({
      name: "HD + UHD",
      domain: "movie",
      slots: [
        { ...base, key: "1080p", label: "HD", lifecycle: normalizeRepresentationLifecycle() },
        {
          ...base,
          key: "2160p",
          label: "UHD",
          lifecycle: {
            ...normalizeRepresentationLifecycle(),
            publishToMediaServer: false,
            publishToTdarr: true,
          },
        },
      ],
    });
    const movies = new MovieRepository(db);
    const movieId = await movies.create({ title: "Two versions", year: 2026 });
    await db
      .updateTable("movies")
      .set({ representation_profile_id: profileId })
      .where("identity_id", "=", movieId)
      .execute();
    const editionId = (await movies.get(movieId))!.editions[0]!.id;
    const reps = new MovieRepresentationRepository(db);
    const now = nowIso();
    const attach = async (slotKey: string, filePath: string) => {
      const repId = await reps.ensureSlot({ editionId, slotKey, monitored: true });
      const fileId = randomUUID();
      await db
        .insertInto("file_assets")
        .values({
          id: fileId,
          path: filePath,
          size_bytes: 100,
          mtime: null,
          media_info: null,
          discovered_at: now,
          verified_at: now,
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
      await reps.attachFile(repId, fileId);
    };
    // Plex/Jellyfin multi-version layout: both versions side by side in one movie folder
    const hd = "/library/Two Versions (2026)/Two Versions (2026) - 1080p.mkv";
    const uhd = "/library/Two Versions (2026)/Two Versions (2026) - 2160p.mkv";
    await attach("1080p", hd);
    await attach("2160p", uhd);
    const handoff = await postImportHandoffPaths(db, [hd, uhd]);
    expect(handoff.mediaServer).toEqual([hd]);
    expect(handoff.tdarr).toEqual([hd, uhd]);
  });

  it("normalizes legacy slots to backwards-compatible safe defaults", () => {
    expect(normalizeRepresentationLifecycle()).toEqual({
      subtitlesEnabled: true,
      subtitleProfileId: null,
      publishToMediaServer: true,
      publishToTdarr: true,
      retention: {
        mode: "keep",
        minimumAgeDays: 30,
        gracePeriodDays: 0,
        requireWatched: false,
        requireStoragePressure: false,
      },
    });
  });

  it("forecasts from observed same-slot evidence and only plans retention candidates", async () => {
    const ctx = await dbContext();
    const db = ctx.handle.db;
    const profiles = new RepresentationProfileRepository(db);
    const profileId = await profiles.create({
      name: "HD + UHD lifecycle",
      domain: "movie",
      slots: [
        {
          key: "1080p",
          label: "HD",
          qualityProfileId: null,
          rootFolderId: null,
          clientTag: "hd",
          required: true,
          lifecycle: {
            subtitlesEnabled: false,
            subtitleProfileId: null,
            publishToMediaServer: true,
            publishToTdarr: false,
            retention: { mode: "managed", minimumAgeDays: 30 },
          },
        },
        {
          key: "2160p",
          label: "UHD",
          qualityProfileId: null,
          rootFolderId: null,
          clientTag: "uhd",
          required: true,
        },
      ],
    });
    const movies = new MovieRepository(db);
    const reps = new MovieRepresentationRepository(db);
    const first = await movies.create({ title: "First", year: 2020 });
    const second = await movies.create({ title: "Second", year: 2021 });
    for (const id of [first, second]) {
      await db
        .updateTable("movies")
        .set({ representation_profile_id: profileId })
        .where("identity_id", "=", id)
        .execute();
    }
    const firstMovie = await movies.get(first);
    const edition =
      firstMovie!.editions.find((candidate) => candidate.isDefault) ?? firstMovie!.editions[0]!;
    const repId = await reps.ensureSlot({
      editionId: edition.id,
      slotKey: "1080p",
      monitored: true,
    });
    const fileId = randomUUID();
    const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
    await db
      .insertInto("file_assets")
      .values({
        id: fileId,
        path: "/library/first-hd.mkv",
        size_bytes: 100,
        mtime: null,
        media_info: null,
        discovered_at: old,
        verified_at: old,
        missing_since: null,
        created_at: old,
        updated_at: nowIso(),
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: "Bluray-1080p",
        post_processing_until: null,
      })
      .execute();
    await reps.attachFile(repId, fileId);

    const resolved = await resolveFileRepresentationLifecycle(db, fileId);
    expect(resolved.slotKey).toBe("1080p");
    expect(resolved.lifecycle.subtitlesEnabled).toBe(false);
    expect(resolved.lifecycle.publishToTdarr).toBe(false);
    expect(
      await postImportHandoffPaths(db, [
        "/library/first-hd.mkv",
        "/library/first-hd.mkv",
        "/unregistered.mkv",
      ])
    ).toEqual({ tdarr: [], mediaServer: ["/library/first-hd.mkv"] });

    const forecast = await representationProfileForecast(db, profileId, new Date());
    expect(forecast).not.toBeNull();
    const hd = forecast!.slots.find((slot) => slot.slot === "1080p")!;
    expect(hd.currentBytes).toBe(100);
    expect(hd.presentCount).toBe(1);
    expect(hd.missingMonitoredCount).toBe(1);
    expect(hd.sampleAverageBytes).toBe(100);
    expect(hd.forecastAdditionalBytes).toBe(100);
    expect(hd.projectedBytes).toBe(200);
    expect(hd.retentionCandidates).toHaveLength(1);
    expect(hd.potentialRetentionBytes).toBe(100);
    expect(hd.retentionCandidates[0]).toMatchObject({
      fileAssetId: fileId,
      itemLabel: "First (2020)",
      resourceRef: `movie:${first}`,
    });

    const uhd = forecast!.slots.find((slot) => slot.slot === "2160p")!;
    expect(uhd.missingMonitoredCount).toBe(2);
    expect(uhd.sampleAverageBytes).toBeNull();
    expect(uhd.forecastAdditionalBytes).toBeNull();
    expect(uhd.projectedBytes).toBeNull();
    expect(uhd.retentionCandidates).toHaveLength(0);

    // An active (or malformed) external processing hold is never rendered as an apparently safe
    // retention candidate. The execution path independently repeats this check.
    await db
      .updateTable("file_assets")
      .set({ post_processing_until: new Date(Date.now() + 86_400_000).toISOString() })
      .where("id", "=", fileId)
      .execute();
    const held = await representationProfileForecast(db, profileId, new Date());
    expect(held!.slots.find((slot) => slot.slot === "1080p")!.retentionCandidates).toHaveLength(0);

    // Retiring a representation is a one-file operation. If a slot has multiple live files, the
    // forecast withholds all of them instead of asking an operator to guess which sibling is safe.
    await db
      .updateTable("file_assets")
      .set({ post_processing_until: null })
      .where("id", "=", fileId)
      .execute();
    const siblingId = randomUUID();
    await db
      .insertInto("file_assets")
      .values({
        id: siblingId,
        path: "/library/first-hd-part-2.mkv",
        size_bytes: 50,
        mtime: null,
        media_info: null,
        discovered_at: old,
        verified_at: old,
        missing_since: null,
        created_at: old,
        updated_at: nowIso(),
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: "Bluray-1080p",
        post_processing_until: null,
      })
      .execute();
    await reps.attachFile(repId, siblingId);
    const multiFile = await representationProfileForecast(db, profileId, new Date());
    expect(
      multiFile!.slots.find((slot) => slot.slot === "1080p")!.retentionCandidates
    ).toHaveLength(0);
  });

  it("keeps the movie representation search action scoped to the requested slot", async () => {
    const ctx = await dbContext();
    const dataDir = mkdtempSync(path.join(tmpdir(), "mediarr-rep-lifecycle-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: dataDir,
      MEDIARR_LOG_LEVEL: "error",
    });
    const runtime = createRuntime(ctx.handle.db, { dataDir, pollMs: 25 });
    const app = await buildApp({
      config,
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(dataDir, "no-dist"),
    });
    cleanups.push(() => app.close());
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
    let captured: { type: string; payload: unknown } | null = null;
    runtime.engine.enqueue = (async (type: string, payload: unknown) => {
      captured = { type, payload };
      return "job-scoped";
    }) as typeof runtime.engine.enqueue;

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/library/movie/movie-1/representations/2160p/search",
      headers: { cookie },
    });
    expect(response.statusCode).toBe(202);
    expect(captured).toEqual({
      type: "acquire.search",
      payload: { resourceRef: "movie:movie-1", representationSlot: "2160p" },
    });
  });
});
