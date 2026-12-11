import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "@mediarr/config";
import { afterEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import {
  MovieRepository,
  MovieRepresentationRepository,
  RepresentationProfileRepository,
  SeriesRepository,
  EpisodeRepresentationRepository,
  RootFolderRepository,
  beginVideoRootOverride,
  settleVideoRootOverride,
} from "@mediarr/domain";
import { TombstoneService } from "@mediarr/metadata";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultRepresentations } from "./services/representations.js";
import {
  DownloadAdoptionService,
  adoptionReasonCode,
  parseAdoptionResourceRef,
  type DownloadAdoptionInput,
} from "./services/downloadAdoption.js";

const cleanups: (() => Promise<void>)[] = [];
const clientKey = (clientId: string): string =>
  createHash("sha256")
    .update(JSON.stringify({ scope: "download-adoption-client", clientId }))
    .digest("hex");
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});
async function fixture() {
  const ctx = await createSqliteTestDb();
  cleanups.push(ctx.cleanup);
  const db = ctx.handle.db;
  await ensureDefaultRepresentations(db, { movie: "/library/movies", series: "/library/series" });
  const profile = (await new RepresentationProfileRepository(db).defaultFor("movie"))!;
  const movieId = await new MovieRepository(db).create({
    title: "Explicit owner selection",
    year: 2026,
  });
  const movie = (await new MovieRepository(db).get(movieId))!;
  const representationSlotId = await new MovieRepresentationRepository(db).ensureSlot({
    editionId: movie.editions[0]!.id,
    slotKey: "default",
    rootFolderId: profile.slots[0]!.rootFolderId,
    monitored: true,
  });
  const now = nowIso();
  await db
    .insertInto("download_clients")
    .values({
      id: "client",
      name: "fixture",
      kind: "qbittorrent",
      enabled: 1,
      priority: 1,
      host: "fixture.invalid",
      port: 8080,
      use_ssl: 0,
      url_base: null,
      username: null,
      password: null,
      api_key: null,
      category: "radarr",
      settings: "{}",
      created_at: now,
      updated_at: now,
    })
    .execute();
  await db
    .insertInto("download_client_health")
    .values({
      client_id: "client",
      state: "healthy",
      version: "5",
      last_test_at: now,
      last_ok_at: now,
      last_error: null,
      job_count: 1,
      updated_at: now,
    })
    .execute();
  await db
    .insertInto("download_client_observed_jobs")
    .values({
      id: "client:EXACT-HASH",
      client_id: "client",
      external_id: "EXACT-HASH",
      name: "Donor title differs from canonical title",
      state: "downloading",
      progress: 0.4,
      size_bytes: 100,
      downloaded_bytes: 40,
      uploaded_bytes: 0,
      ratio: 0,
      seeding: 0,
      category: "radarr",
      tags: "[]",
      save_path: "/downloads",
      content_path: "/downloads/exact-job",
      error_message: null,
      ownership: "donor",
      grab_id: null,
      first_seen_at: now,
      last_seen_at: now,
      gone_at: null,
    })
    .execute();
  const input: DownloadAdoptionInput = {
    observationId: "client:EXACT-HASH",
    clientId: "client",
    externalId: "EXACT-HASH",
    resourceRef: `movie:${movieId}`,
    representationSlotId,
  };
  return { db, input, service: new DownloadAdoptionService(db), profile, handle: ctx.handle };
}

describe("explicit observed download adoption", () => {
  it("holds adoption while a root moves and rejects a preview after same-root override revision drift", async () => {
    const f = await fixture(),
      owner = { domain: "movie" as const, id: f.input.resourceRef.slice(6) };
    const root = await new RootFolderRepository(f.db).create({
      domain: "movie",
      path: "/library/custom",
      label: "Local override",
    });
    await beginVideoRootOverride(f.db, owner, {
      slotKey: "default",
      rootFolderId: root,
      expectedRevision: 0,
      pendingMoveToken: "c".repeat(64),
    });
    await expect(f.service.inspect(f.input)).rejects.toThrow("PENDING");
    await f.db
      .updateTable("movie_representations")
      .set({ root_folder_id: root })
      .where("id", "=", f.input.representationSlotId!)
      .execute();
    await settleVideoRootOverride(f.db, owner, "default", "c".repeat(64));
    expect(await f.service.inspect(f.input)).toMatchObject({
      root: { id: root },
      rootPolicy: { overrideRevision: 2 },
    });
    const preview = await f.service.preview(f.input);
    await beginVideoRootOverride(f.db, owner, {
      slotKey: "default",
      rootFolderId: root,
      expectedRevision: 2,
      pendingMoveToken: "d".repeat(64),
    });
    await settleVideoRootOverride(f.db, owner, "default", "d".repeat(64));
    await expect(f.service.apply(preview.reportId, "same-root-drift")).rejects.toThrow("changed");
    expect(await f.db.selectFrom("grabs").selectAll().execute()).toEqual([]);
  });

  it("reports a path-free readiness summary without mutating the database", async () => {
    const f = await fixture();
    const before = {
      reports: await f.db.selectFrom("migration_reports").selectAll().execute(),
      clients: await f.db.selectFrom("download_clients").selectAll().execute(),
      health: await f.db.selectFrom("download_client_health").selectAll().execute(),
      jobs: await f.db.selectFrom("download_client_observed_jobs").selectAll().execute(),
    };

    const result = await f.service.readiness();
    expect(result.clientLimit).toBe(100);
    expect(result.truncated).toBe(false);
    expect(result.totals).toMatchObject({
      clients: 1,
      observedJobs: 1,
      mediarrOwnedJobs: 0,
      readyForMappingJobs: 1,
      blockedJobs: 0,
      blockedClients: 0,
    });
    expect(result.clients).toEqual([
      expect.objectContaining({
        clientId: clientKey("client"),
        kind: "qbittorrent",
        enabled: true,
        healthState: "healthy",
        observedJobs: 1,
        mediarrOwnedJobs: 0,
        readyForMappingJobs: 1,
        blockedJobs: 0,
        blockers: [],
      }),
    ]);
    expect(JSON.stringify(result)).not.toMatch(
      /save_path|content_path|Donor title|EXACT-HASH|client:EXACT-HASH|downloads|fixture/
    );
    expect(await f.db.selectFrom("migration_reports").selectAll().execute()).toEqual(
      before.reports
    );
    expect(await f.db.selectFrom("download_clients").selectAll().execute()).toEqual(before.clients);
    expect(await f.db.selectFrom("download_client_health").selectAll().execute()).toEqual(
      before.health
    );
    expect(await f.db.selectFrom("download_client_observed_jobs").selectAll().execute()).toEqual(
      before.jobs
    );
  });

  it("reports bounded opaque per-job recovery entries without leaking job content", async () => {
    const f = await fixture();
    const result = await f.service.readiness();
    const repeated = await f.service.readiness();
    expect(result).toEqual(
      expect.objectContaining({
        jobLimit: 100,
        jobsTruncated: false,
        jobs: [
          expect.objectContaining({
            observationId: expect.any(String),
            clientId: expect.any(String),
            readiness: "ready",
            observedAt: expect.any(String),
            blockerCodes: [],
            refreshGuidance: expect.stringContaining("mapping"),
          }),
        ],
      })
    );
    expect(result.jobs[0]!.observationId).not.toContain("EXACT-HASH");
    expect(result.jobs[0]!.observationId).not.toContain("client:");
    expect(JSON.stringify(result.jobs[0])).not.toMatch(
      /EXACT-HASH|Donor title|save_path|content_path|downloads/
    );
    expect(repeated.jobs).toEqual(result.jobs);
  });

  it("uses the opaque readiness key to return the exact observed job", async () => {
    const f = await fixture();
    const readiness = await f.service.readiness();
    const key = readiness.jobs[0]!.observationId;
    const choices = await f.service.choices("does-not-match", key);
    expect(choices.observations).toEqual([
      expect.objectContaining({ observationId: f.input.observationId }),
    ]);
    expect(JSON.stringify(choices.observations)).toContain(
      "Donor title differs from canonical title"
    );
  });

  it("orders ordinary observation choices by stable id when timestamps tie", async () => {
    const f = await fixture();
    const base = await f.db
      .selectFrom("download_client_observed_jobs")
      .selectAll()
      .where("id", "=", f.input.observationId)
      .executeTakeFirstOrThrow();
    await f.db
      .insertInto("download_client_observed_jobs")
      .values([
        { ...base, id: "tie:z", external_id: "tie-z", name: "Tie title" },
        { ...base, id: "tie:a", external_id: "tie-a", name: "Tie title" },
      ])
      .execute();
    await f.db
      .updateTable("download_client_health")
      .set({ job_count: 3 })
      .where("client_id", "=", "client")
      .execute();

    const choices = await f.service.choices("Tie title");
    expect(choices.observations.map((observation) => observation.observationId)).toEqual([
      "tie:a",
      "tie:z",
    ]);
  });

  it("orders equal-title target choices by stable identity and slot ids", async () => {
    const f = await fixture();
    const targetIds: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const identityId = await new MovieRepository(f.db).create({
        title: "Stable target",
        year: 2030,
      });
      const movie = (await new MovieRepository(f.db).get(identityId))!;
      await new MovieRepresentationRepository(f.db).ensureSlot({
        editionId: movie.editions[0]!.id,
        slotKey: "default",
        rootFolderId: f.profile.slots[0]!.rootFolderId,
        monitored: true,
      });
      targetIds.push(`movie:${identityId}`);
    }

    const choices = await f.service.choices("Stable target");
    expect(choices.targets.map((target) => target.resourceRef)).toEqual(targetIds.sort());
  });

  it("classifies owned, stale, failed, missing-path, and incomplete jobs with stable blockers", async () => {
    const f = await fixture();
    const now = nowIso();
    await f.db
      .insertInto("download_clients")
      .values([
        {
          id: "failed",
          name: "Failed client",
          kind: "transmission",
          enabled: 1,
          priority: 1,
          host: "failed.invalid",
          port: 1,
          use_ssl: 0,
          url_base: null,
          username: null,
          password: null,
          api_key: null,
          category: null,
          settings: "{}",
          created_at: now,
          updated_at: now,
        },
        {
          id: "incomplete",
          name: "Incomplete client",
          kind: "deluge",
          enabled: 1,
          priority: 1,
          host: "incomplete.invalid",
          port: 1,
          use_ssl: 0,
          url_base: null,
          username: null,
          password: null,
          api_key: null,
          category: null,
          settings: "{}",
          created_at: now,
          updated_at: now,
        },
      ])
      .execute();
    await f.db
      .insertInto("download_client_health")
      .values([
        {
          client_id: "failed",
          state: "failed",
          version: null,
          last_test_at: now,
          last_ok_at: null,
          last_error: "private error",
          job_count: 1,
          updated_at: now,
        },
        {
          client_id: "incomplete",
          state: "healthy",
          version: "1",
          last_test_at: now,
          last_ok_at: now,
          last_error: null,
          job_count: 3,
          updated_at: now,
        },
      ])
      .execute();
    const base = await f.db
      .selectFrom("download_client_observed_jobs")
      .selectAll()
      .where("id", "=", f.input.observationId)
      .executeTakeFirstOrThrow();
    await f.db
      .insertInto("download_client_observed_jobs")
      .values([
        {
          ...base,
          id: "failed:job",
          client_id: "failed",
          external_id: "failed-job",
          state: "failed",
        },
        {
          ...base,
          id: "incomplete:job",
          client_id: "incomplete",
          external_id: "incomplete-job",
          content_path: null,
        },
        {
          ...base,
          id: "incomplete:owned",
          client_id: "incomplete",
          external_id: "incomplete-owned",
          ownership: "mediarr",
          grab_id: randomUUID(),
        },
      ])
      .execute();
    await f.db
      .updateTable("download_client_observed_jobs")
      .set({ last_seen_at: "2000-01-01T00:00:00.000Z" })
      .where("id", "=", f.input.observationId)
      .execute();

    const result = await f.service.readiness();
    const byId = new Map(result.clients.map((client) => [client.clientId, client]));
    expect(byId.get(clientKey("client"))).toEqual(
      expect.objectContaining({
        readyForMappingJobs: 0,
        blockedJobs: 1,
        blockers: [expect.objectContaining({ code: "stale-job-observation", count: 1 })],
      })
    );
    expect(byId.get(clientKey("failed"))).toEqual(
      expect.objectContaining({
        healthState: "failed",
        readyForMappingJobs: 0,
        blockedJobs: 1,
        blockers: expect.arrayContaining([
          expect.objectContaining({ code: "failed-health" }),
          expect.objectContaining({ code: "failed-job", count: 1 }),
        ]),
      })
    );
    expect(byId.get(clientKey("incomplete"))).toEqual(
      expect.objectContaining({
        mediarrOwnedJobs: 1,
        blockedJobs: 1,
        blockers: expect.arrayContaining([
          expect.objectContaining({ code: "incomplete-active-inventory" }),
          expect.objectContaining({ code: "missing-content-path", count: 1 }),
        ]),
      })
    );
    expect(result.jobs).toHaveLength(4);
    expect(result.jobs.filter((job) => job.readiness === "owned")).toHaveLength(1);
    expect(result.jobs.some((job) => job.blockerCodes.includes("stale-job-observation"))).toBe(
      true
    );
    expect(result.jobs.some((job) => job.blockerCodes.includes("failed-job"))).toBe(true);
    expect(result.jobs.some((job) => job.blockerCodes.includes("missing-content-path"))).toBe(true);
    expect(
      result.jobs.every((job) => !JSON.stringify(job).match(/EXACT-HASH|downloads|content_path/))
    ).toBe(true);
    expect(result.totals).toMatchObject({
      observedJobs: 4,
      mediarrOwnedJobs: 1,
      readyForMappingJobs: 0,
      blockedJobs: 3,
      blockedClients: 3,
    });
  });

  it("blocks inconsistent ownership evidence instead of reporting the job as Mediarr-owned", async () => {
    const f = await fixture();
    const base = await f.db
      .selectFrom("download_client_observed_jobs")
      .selectAll()
      .where("id", "=", f.input.observationId)
      .executeTakeFirstOrThrow();
    await f.db
      .insertInto("download_client_observed_jobs")
      .values({
        ...base,
        id: "client:inconsistent",
        external_id: "inconsistent",
        ownership: "mediarr",
        grab_id: null,
      })
      .execute();
    await f.db
      .updateTable("download_client_health")
      .set({ job_count: 2 })
      .where("client_id", "=", "client")
      .execute();

    const result = await f.service.readiness();
    expect(result.totals).toMatchObject({
      observedJobs: 2,
      mediarrOwnedJobs: 0,
      readyForMappingJobs: 1,
      blockedJobs: 1,
      blockedClients: 1,
    });
    expect(result.clients[0]).toEqual(
      expect.objectContaining({
        mediarrOwnedJobs: 0,
        readyForMappingJobs: 1,
        blockedJobs: 1,
        blockers: [expect.objectContaining({ code: "inconsistent-ownership-evidence", count: 1 })],
      })
    );
  });

  it("bounds readiness to the first 100 clients in deterministic order", async () => {
    const f = await fixture();
    const now = nowIso();
    const clients = Array.from({ length: 101 }, (_, index) => ({
      id: `bounded-${String(index).padStart(3, "0")}`,
      name: `Bounded ${index}`,
      kind: "qbittorrent",
      enabled: 1,
      priority: 0,
      host: "bounded.invalid",
      port: 1,
      use_ssl: 0,
      url_base: null,
      username: null,
      password: null,
      api_key: null,
      category: null,
      settings: "{}",
      created_at: now,
      updated_at: now,
    }));
    await f.db.insertInto("download_clients").values(clients).execute();
    const result = await f.service.readiness();
    expect(result.truncated).toBe(true);
    expect(result.clients).toHaveLength(100);
    expect(result.clients.map((client) => client.clientId)).toEqual(
      clients.slice(0, 100).map((client) => clientKey(client.id))
    );
    expect(result.totals.clients).toBe(100);
  });

  it("keeps readiness handoff keys inside the same bounded job window", async () => {
    const f = await fixture();
    const base = await f.db
      .selectFrom("download_client_observed_jobs")
      .selectAll()
      .where("id", "=", f.input.observationId)
      .executeTakeFirstOrThrow();
    const observedAt = new Date(Date.now() + 1_000).toISOString();
    await f.db
      .insertInto("download_client_observed_jobs")
      .values(
        Array.from({ length: 101 }, (_, index) => ({
          ...base,
          id: `bounded:${String(index).padStart(3, "0")}`,
          external_id: `bounded-${index}`,
          name: `Bounded ${index}`,
          last_seen_at: observedAt,
        }))
      )
      .execute();
    await f.db
      .updateTable("download_client_health")
      .set({ job_count: 102 })
      .where("client_id", "=", "client")
      .execute();

    const readiness = await f.service.readiness();
    expect(readiness.jobs).toHaveLength(100);
    expect(readiness.jobsTruncated).toBe(true);
    expect(readiness.jobs.every((job) => job.readiness === "ready")).toBe(true);
    for (const job of readiness.jobs) {
      await expect(f.service.choices("does-not-match", job.observationId)).resolves.toEqual(
        expect.objectContaining({
          observations: [expect.objectContaining({ clientId: "client" })],
        })
      );
    }

    const outsideWindowKey = createHash("sha256")
      .update(
        JSON.stringify({
          scope: "download-adoption-observation",
          observationId: "bounded:100",
        })
      )
      .digest("hex");
    expect(readiness.jobs.some((job) => job.observationId === outsideWindowKey)).toBe(false);
    await expect(f.service.choices("", outsideWindowKey)).resolves.toEqual(
      expect.objectContaining({ observations: [] })
    );
  });

  it("requires admin authentication for readiness", async () => {
    const f = await fixture();
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-adoption-readiness-api-"));
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: dir,
      MEDIARR_LOG_LEVEL: "error",
    });
    const runtime = createRuntime(f.db, { pollMs: 25, dataDir: dir });
    const app = await buildApp({
      config,
      dbHandle: f.handle,
      runtime,
      webDistDir: path.join(dir, "no-web"),
    });
    await app.ready();
    cleanups.push(async () => {
      await runtime.stop();
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const unauthenticated = await app.inject({
      method: "GET",
      url: "/api/v1/download-clients/adoption/readiness",
    });
    expect(unauthenticated.statusCode).toBe(401);
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
    const beforeAuthenticatedRead = {
      reports: await f.db.selectFrom("migration_reports").selectAll().execute(),
      clients: await f.db.selectFrom("download_clients").selectAll().execute(),
      health: await f.db.selectFrom("download_client_health").selectAll().execute(),
      jobs: await f.db.selectFrom("download_client_observed_jobs").selectAll().execute(),
    };
    const authenticated = await app.inject({
      method: "GET",
      url: "/api/v1/download-clients/adoption/readiness",
      headers: { cookie },
    });
    expect(authenticated.statusCode).toBe(200);
    const readiness = authenticated.json();
    expect(readiness.totals).toMatchObject({ clients: 1, observedJobs: 1 });
    expect(JSON.stringify(readiness)).not.toMatch(
      /save_path|content_path|Donor title|EXACT-HASH|client:EXACT-HASH|downloads/
    );
    expect(await f.db.selectFrom("migration_reports").selectAll().execute()).toEqual(
      beforeAuthenticatedRead.reports
    );
    expect(await f.db.selectFrom("download_clients").selectAll().execute()).toEqual(
      beforeAuthenticatedRead.clients
    );
    expect(await f.db.selectFrom("download_client_health").selectAll().execute()).toEqual(
      beforeAuthenticatedRead.health
    );
    expect(await f.db.selectFrom("download_client_observed_jobs").selectAll().execute()).toEqual(
      beforeAuthenticatedRead.jobs
    );
    await f.db.updateTable("users").set({ role: "user" }).execute();
    const nonAdmin = await app.inject({
      method: "GET",
      url: "/api/v1/download-clients/adoption/readiness",
      headers: { cookie },
    });
    expect(nonAdmin.statusCode).toBe(403);
  });

  it("searches older observations and episode titles, labels numbering, and respects season monitoring", async () => {
    const f = await fixture();
    const existing = await f.db
      .selectFrom("download_client_observed_jobs")
      .selectAll()
      .where("id", "=", f.input.observationId)
      .executeTakeFirstOrThrow();
    for (let i = 0; i < 101; i++)
      await f.db
        .insertInto("download_client_observed_jobs")
        .values({
          ...existing,
          id: `new:${i}`,
          external_id: `new:${i}`,
          name: `Recent ${i}`,
          last_seen_at: new Date(Date.now() + 10).toISOString(),
        })
        .execute();
    const found = await f.service.choices("Donor title");
    expect(found.observations.map((row) => row.observationId)).toEqual([f.input.observationId]);
    const series = new SeriesRepository(f.db);
    const seriesId = await series.create({ title: "Different series" });
    const seasonId = await series.addSeason(seriesId, 2);
    const episodeId = await series.addEpisode(seriesId, {
      seasonNumber: 2,
      episodeNumber: 3,
      title: "Unique episode search",
    });
    const profile = (await new RepresentationProfileRepository(f.db).defaultFor("series"))!;
    const representationSlotId = await new EpisodeRepresentationRepository(f.db).ensureSlot({
      episodeIdentityId: episodeId,
      slotKey: "default",
      rootFolderId: profile.slots[0]!.rootFolderId,
      monitored: true,
    });
    const choices = await f.service.choices("Unique episode");
    expect(choices.targets).toEqual([
      expect.objectContaining({
        resourceRef: `episode:${episodeId}`,
        title: "Different series — S02E03 — Unique episode search",
      }),
    ]);
    await f.db
      .updateTable("download_client_health")
      .set({ job_count: 102 })
      .where("client_id", "=", "client")
      .execute();
    await f.db.updateTable("seasons").set({ monitored: 0 }).where("id", "=", seasonId).execute();
    await expect(
      f.service.preview({ ...f.input, resourceRef: `episode:${episodeId}`, representationSlotId })
    ).rejects.toThrow("season is missing, ambiguous or unmonitored");
    await f.db.updateTable("seasons").set({ monitored: 1 }).where("id", "=", seasonId).execute();
    const preview = await f.service.preview({
      ...f.input,
      resourceRef: `episode:${episodeId}`,
      representationSlotId,
    });
    const tombstones = new TombstoneService(f.db);
    const tombstoneId = await tombstones.record({
      resourceRef: `series:${seriesId}`,
      title: "Stopped series",
      reason: "operator_deleted",
    });
    await expect(f.service.apply(preview.reportId, "parent-fence")).rejects.toThrow("tombstone");
    await tombstones.clear(tombstoneId);
    const adopted = await f.service.apply(preview.reportId, "explicit-episode");
    expect(
      await f.db
        .selectFrom("grabs")
        .select(["resource_ref", "representation_slot_id"])
        .where("id", "=", adopted.grabId)
        .executeTakeFirstOrThrow()
    ).toEqual({
      resource_ref: `episode:${episodeId}`,
      representation_slot_id: representationSlotId,
    });
  });
  it("requires admin authentication and permits only the explicit DB adoption under Observe", async () => {
    const f = await fixture();
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-adoption-api-"));
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: dir,
      MEDIARR_LOG_LEVEL: "error",
    });
    const runtime = createRuntime(f.db, { pollMs: 25, dataDir: dir });
    const app = await buildApp({
      config,
      dbHandle: f.handle,
      runtime,
      webDistDir: path.join(dir, "no-web"),
    });
    await app.ready();
    cleanups.push(async () => {
      await runtime.stop();
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
    await runtime.mode.setObserve(true);
    const unauthenticated = await app.inject({
      method: "POST",
      url: "/api/v1/download-clients/adoption/preview",
      payload: f.input,
    });
    expect(unauthenticated.statusCode).toBe(401);
    const choices = await app.inject({
      method: "GET",
      url: "/api/v1/download-clients/adoption/choices",
      headers: { cookie },
    });
    expect(choices.statusCode).toBe(200);
    expect(
      choices
        .json()
        .targets.some(
          (target: { representationSlotId: string }) =>
            target.representationSlotId === f.input.representationSlotId
        )
    ).toBe(true);
    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/download-clients/adoption/preview",
      headers: { cookie },
      payload: f.input,
    });
    expect(preview.statusCode).toBe(200);
    const apply = await app.inject({
      method: "POST",
      url: "/api/v1/download-clients/adoption/apply",
      headers: { cookie },
      payload: { reportId: preview.json().reportId },
    });
    expect(apply.statusCode).toBe(200);
    expect((await runtime.mode.observeStatus()).observe).toBe(true);
    expect(await f.db.selectFrom("jobs").select("id").execute()).toEqual([]);
    expect(await f.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
    await f.db.updateTable("users").set({ role: "user" }).execute();
    const unauthorized = await app.inject({
      method: "POST",
      url: "/api/v1/download-clients/adoption/apply",
      headers: { cookie },
      payload: { reportId: preview.json().reportId },
    });
    expect(unauthorized.statusCode).toBe(403);
  });
  it("blocks an ambiguous legacy acquisition for the selected resource", async () => {
    const f = await fixture();
    const preview = await f.service.preview(f.input);
    const adopted = await f.service.apply(preview.reportId, "fixture");
    await f.db
      .updateTable("grabs")
      .set({
        external_client_job_id: "another-job",
        representation_slot_id: null,
        representation_slot_key: null,
        representation_slot: null,
      })
      .where("id", "=", adopted.grabId)
      .execute();
    await f.db
      .updateTable("download_client_observed_jobs")
      .set({ ownership: "unknown", grab_id: null })
      .where("id", "=", f.input.observationId)
      .execute();
    await expect(f.service.preview(f.input)).rejects.toThrow("already has an acquisition");
  });
  it("binds only the reviewed job and canonical slot, keeps sources, and never enqueues or touches a client", async () => {
    const f = await fixture();
    await f.db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" }))
      .execute();
    const preview = await f.service.preview(f.input);
    expect(await f.db.selectFrom("grabs").select("id").execute()).toEqual([]);
    const result = await f.service.apply(preview.reportId, "fixture-adopt");
    expect(await f.service.apply(preview.reportId, "fixture-retry")).toEqual(result);
    const grab = await f.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", result.grabId)
      .executeTakeFirstOrThrow();
    expect(grab).toMatchObject({
      download_client_id: "client",
      external_client_job_id: "EXACT-HASH",
      resource_ref: f.input.resourceRef,
      representation_slot_id: f.input.representationSlotId,
      representation_slot_key: "default",
      status: "sent",
      output_path: "/downloads/exact-job",
    });
    expect(
      await f.db
        .selectFrom("download_client_observed_jobs")
        .select(["ownership", "grab_id"])
        .where("id", "=", f.input.observationId)
        .executeTakeFirstOrThrow()
    ).toEqual({ ownership: "mediarr", grab_id: result.grabId });
    expect(
      (
        await f.db
          .selectFrom("seed_contracts")
          .select("source")
          .where("grab_id", "=", result.grabId)
          .executeTakeFirstOrThrow()
      ).source
    ).toBe("migration-adoption");
    expect(await f.db.selectFrom("jobs").select("id").execute()).toEqual([]);
    expect(await f.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
  });

  it("rejects cross-client identity and foreign representation mappings", async () => {
    const f = await fixture();
    await expect(f.service.preview({ ...f.input, clientId: "other-client" })).rejects.toThrow(
      "exact client"
    );
    await expect(f.service.preview({ ...f.input, externalId: "same-looking-job" })).rejects.toThrow(
      "exact client"
    );
    await expect(
      f.service.preview({ ...f.input, representationSlotId: randomUUID() })
    ).rejects.toThrow("does not belong");
    await expect(f.service.preview({ ...f.input, resourceRef: "season:pack" })).rejects.toThrow(
      "one explicit movie or episode"
    );
  });

  it("adopts a reviewed transfer after normal download and health refreshes", async () => {
    const f = await fixture();
    const preview = await f.service.preview(f.input);
    const refreshedAt = nowIso();
    await f.db.updateTable("download_client_observed_jobs").set({
      last_seen_at: refreshedAt,
      state: "completed",
      progress: 1,
      downloaded_bytes: 4096,
      uploaded_bytes: 2048,
      ratio: 0.5,
      seeding: 1,
      download_speed: 0,
    }).where("id", "=", f.input.observationId).execute();
    await f.db.updateTable("download_client_health").set({
      last_test_at: refreshedAt,
      last_ok_at: refreshedAt,
    }).where("client_id", "=", f.input.clientId).execute();

    const { grabId } = await f.service.apply(preview.reportId, "progress-refresh");
    const grab = await f.db.selectFrom("grabs").select(["last_progress", "external_client_job_id"])
      .where("id", "=", grabId).executeTakeFirstOrThrow();
    expect(grab).toEqual({ last_progress: 1, external_client_job_id: f.input.externalId });
  });

  it("rejects refreshed observation changes and stale observations rather than silently remapping", async () => {
    const f = await fixture();
    const preview = await f.service.preview(f.input);
    await f.db
      .updateTable("download_client_observed_jobs")
      .set({ content_path: "/downloads/replaced-job" })
      .where("id", "=", f.input.observationId)
      .execute();
    await expect(f.service.apply(preview.reportId, "changed")).rejects.toThrow(
      "changed since preview"
    );
    await f.db
      .updateTable("download_client_observed_jobs")
      .set({ last_seen_at: "2000-01-01T00:00:00.000Z" })
      .where("id", "=", f.input.observationId)
      .execute();
    await expect(f.service.preview(f.input)).rejects.toThrow("stale");
    expect(await f.db.selectFrom("grabs").select("id").execute()).toEqual([]);
  });

  it("rejects policy changes and deletion tombstones at apply time", async () => {
    const f = await fixture();
    const preview = await f.service.preview(f.input);
    await new TombstoneService(f.db).record({
      resourceRef: f.input.resourceRef,
      representationSlot: "default",
      title: "Owner removed",
      reason: "operator_deleted",
    });
    await expect(f.service.apply(preview.reportId, "tombstone")).rejects.toThrow("tombstone");
    expect(await f.db.selectFrom("grabs").select("id").execute()).toEqual([]);
  });

  it("rejects a second preview after another preview claims the job", async () => {
    const f = await fixture();
    const one = await f.service.preview(f.input);
    const two = await f.service.preview(f.input);
    await f.service.apply(one.reportId, "first");
    await expect(f.service.apply(two.reportId, "second")).rejects.toThrow(
      "already has Mediarr ownership"
    );
    expect(await f.db.selectFrom("grabs").select("id").execute()).toHaveLength(1);
  });

  it("rejects a root/slot policy edited after preview", async () => {
    const f = await fixture();
    const preview = await f.service.preview(f.input);
    await new RepresentationProfileRepository(f.db).update(f.profile.id, {
      slots: [{ ...f.profile.slots[0]!, rootFolderId: null }],
    });
    await expect(f.service.apply(preview.reportId, "policy-drift")).rejects.toThrow(
      "differs from current policy"
    );
  });

  it("parses adoption targets defensively", () => {
    expect(parseAdoptionResourceRef("movie:abc")).toEqual({ kind: "movie", identityId: "abc" });
    expect(parseAdoptionResourceRef("season:abc:2")).toEqual({
      kind: "season",
      seriesId: "abc",
      from: 2,
      to: 2,
    });
    expect(parseAdoptionResourceRef("seasons:abc:1-3")).toEqual({
      kind: "seasons",
      seriesId: "abc",
      from: 1,
      to: 3,
    });
    for (const bad of [
      "season:pack",
      "seasons:abc:3-1",
      "seasons:abc:2-2",
      "seasons:abc:1-99",
      "series:abc",
      "movie:a:b",
      "episode:",
      "season:abc:-1",
      "seasons:abc:1-2:3",
      42,
    ])
      expect(parseAdoptionResourceRef(bad), String(bad)).toBeNull();
  });

  it("previews and adopts an explicit season pack by slot key with stable reason codes", async () => {
    const f = await fixture();
    const series = new SeriesRepository(f.db);
    const seriesId = await series.create({ title: "Explicit Pack" });
    await series.addSeason(seriesId, 1);
    await series.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 1, title: "One" });
    await series.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 2, title: "Two" });
    const packRef = `season:${seriesId}:1`;
    const wrong = await f.service.preview({ ...f.input, resourceRef: packRef }).catch((e) => e);
    expect(adoptionReasonCode(wrong)).toBe("slot-mismatch");
    const missingSlot = await f.service
      .preview({ ...f.input, representationSlotId: null, resourceRef: packRef, slotKey: "nope" })
      .catch((e) => e);
    expect(adoptionReasonCode(missingSlot)).toBe("policy-drift");
    const preview = await f.service.preview({
      ...f.input,
      representationSlotId: null,
      resourceRef: packRef,
      slotKey: "default",
    });
    expect(preview.mapping.episodeCount).toBe(2);
    const adopted = await f.service.apply(preview.reportId, "explicit-pack");
    expect(
      await f.db
        .selectFrom("grabs")
        .select(["resource_ref", "representation_slot_id", "representation_slot_key"])
        .where("id", "=", adopted.grabId)
        .executeTakeFirstOrThrow()
    ).toEqual({
      resource_ref: packRef,
      representation_slot_id: null,
      representation_slot_key: "default",
    });
    expect(
      await f.db
        .selectFrom("migration_reports")
        .select("mode")
        .where("source_location", "=", `grab:${adopted.grabId}`)
        .execute()
    ).toEqual([{ mode: "adoption-pack-pin" }]);
    const stale = await f.service.preview(f.input).catch((e) => e);
    expect(adoptionReasonCode(stale)).toBe("already-owned");
  });
});

describe("OP047 queue handoff", () => {
  const keyOf = (observationId: string) =>
    createHash("sha256")
      .update(JSON.stringify({ scope: "download-adoption-observation", observationId }))
      .digest("hex");

  it("maps exactly one donor queue row to the key the explicit review pre-selects", async () => {
    const f = await fixture();
    const before = await f.db.selectFrom("download_client_observed_jobs").selectAll().execute();
    const result = await f.service.handoff(f.input.observationId, { hideAdult: true });
    expect(result).toEqual({ eligible: true, observationKey: keyOf(f.input.observationId) });
    if (!result.eligible) throw new Error("not eligible");
    // the key opens exactly that row in the existing choices read
    const choices = await f.service.choices("", result.observationKey);
    expect(choices.observations.map((o) => o.observationId)).toEqual([f.input.observationId]);
    // read-only: nothing adopted, no report written
    expect(await f.db.selectFrom("download_client_observed_jobs").selectAll().execute()).toEqual(before);
    expect(await f.db.selectFrom("grabs").selectAll().execute()).toEqual([]);
    expect(await f.db.selectFrom("migration_reports").selectAll().execute()).toEqual([]);
  });

  it("says why a row cannot be handed off", async () => {
    const f = await fixture();
    expect(await f.service.handoff("client:missing", { hideAdult: true })).toEqual({ eligible: false, reason: "not_found" });
    await f.db.updateTable("download_client_observed_jobs").set({ ownership: "mediarr" }).execute();
    expect(await f.service.handoff(f.input.observationId, { hideAdult: true })).toEqual({ eligible: false, reason: "owned" });
    await f.db.updateTable("download_client_observed_jobs").set({ ownership: "unknown" }).execute();
    expect((await f.service.handoff(f.input.observationId, { hideAdult: true })).eligible).toBe(true);
    await f.db.updateTable("download_clients").set({ enabled: 0 }).execute();
    expect(await f.service.handoff(f.input.observationId, { hideAdult: true })).toEqual({ eligible: false, reason: "client_disabled" });
    await f.db.updateTable("download_clients").set({ enabled: 1 }).execute();
    await f.db.updateTable("download_client_observed_jobs").set({ gone_at: nowIso() }).execute();
    expect(await f.service.handoff(f.input.observationId, { hideAdult: true })).toEqual({ eligible: false, reason: "gone" });
  });

  it("keeps an adult client job outside the privacy scope", async () => {
    const f = await fixture();
    await f.db.updateTable("download_client_observed_jobs").set({ category: "mediarr-adult" }).execute();
    expect(await f.service.handoff(f.input.observationId, { hideAdult: true })).toEqual({ eligible: false, reason: "not_found" });
    expect((await f.service.handoff(f.input.observationId, { hideAdult: false })).eligible).toBe(true);
  });

  it("reports a row outside the bounded adoption window instead of widening it", async () => {
    const f = await fixture();
    const base = await f.db
      .selectFrom("download_client_observed_jobs")
      .selectAll()
      .where("id", "=", f.input.observationId)
      .executeTakeFirstOrThrow();
    const newer = new Date(Date.now() + 1_000).toISOString();
    await f.db
      .insertInto("download_client_observed_jobs")
      .values(
        Array.from({ length: 100 }, (_, index) => ({
          ...base,
          id: `newer:${String(index).padStart(3, "0")}`,
          external_id: `newer-${index}`,
          last_seen_at: newer,
        }))
      )
      .execute();
    expect(await f.service.handoff(f.input.observationId, { hideAdult: true })).toEqual({ eligible: false, reason: "outside_window" });
    expect((await f.service.handoff("newer:000", { hideAdult: true })).eligible).toBe(true);
  });

  it("is admin-only over HTTP", async () => {
    const f = await fixture();
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-adoption-handoff-api-"));
    const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" });
    const runtime = createRuntime(f.db, { pollMs: 25, dataDir: dir });
    const app = await buildApp({ config, dbHandle: f.handle, runtime, webDistDir: path.join(dir, "no-web") });
    await app.ready();
    cleanups.push(async () => {
      await runtime.stop();
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const url = `/api/v1/download-clients/adoption/handoff?observationId=${encodeURIComponent(f.input.observationId)}`;
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
    const ok = await app.inject({ method: "GET", url, headers: { cookie } });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toEqual({ eligible: true, observationKey: keyOf(f.input.observationId) });
    await f.db.updateTable("users").set({ role: "user" }).execute();
    expect((await app.inject({ method: "GET", url, headers: { cookie } })).statusCode).toBe(403);
  });
});
