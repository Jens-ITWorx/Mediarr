import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { AdapterRegistry, capabilityTable, type ClientJob } from "@mediarr/download-clients";
import {
  MovieRepository,
  MovieRepresentationRepository,
  RepresentationProfileRepository,
} from "@mediarr/domain";
import { readArrSnapshot } from "@mediarr/migration";
import { SafeHttpClient } from "@mediarr/networking";
import { afterEach, describe, expect, it } from "vitest";
import { createBackup, recordRestoreDrill, restoreDrill } from "./services/backup.js";
import { DownloadAdoptionService } from "./services/downloadAdoption.js";
import { observeDownloadClients } from "./services/downloadObservation.js";
import { MigrationTakeoverService } from "./services/migrationTakeover.js";
import { ensureDefaultRepresentations } from "./services/representations.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

type RootEntry = {
  relativePath: string;
  kind: "directory" | "file" | "other";
  content?: string;
};

function snapshotRoot(root: string, prefix = ""): RootEntry[] {
  return readdirSync(root, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
    .flatMap((entry) => {
      const relativePath = path.join(prefix, entry.name);
      const entryPath = path.join(root, entry.name);
      if (entry.isDirectory()) {
        return [
          { relativePath, kind: "directory" as const },
          ...snapshotRoot(entryPath, relativePath),
        ];
      }
      if (entry.isFile())
        return [
          {
            relativePath,
            kind: "file" as const,
            content: readFileSync(entryPath).toString("base64"),
          },
        ];
      return [{ relativePath, kind: "other" as const }];
    });
}

describe("migration adoption and takeover rehearsal", () => {
  it("preserves one donor job identity through observation, adoption, scoped takeover, Full, and rollback", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "mediarr-migration-rehearsal-"));
    const movieRoot = path.join(workspace, "movies");
    const seriesRoot = path.join(workspace, "series");
    mkdirSync(movieRoot);
    mkdirSync(seriesRoot);
    const donorRequests: Array<{ method: string; path: string }> = [];
    let donor: Server | undefined;
    try {
      donor = createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        donorRequests.push({ method: request.method ?? "", path: url.pathname });
        if (request.method !== "GET") {
          response.statusCode = 405;
          response.setHeader("allow", "GET");
          response.end();
          return;
        }
        if (request.headers["x-api-key"] !== "fixture-api-key") {
          response.statusCode = 401;
          response.end();
          return;
        }
        response.setHeader("content-type", "application/json");
        if (url.pathname === "/api/v3/system/status")
          response.end(JSON.stringify({ version: "5.0-fixture" }));
        else if (url.pathname === "/api/v3/movie")
          response.end(JSON.stringify([{ id: 42, tmdbId: 603, title: "The exact fixture" }]));
        else response.end("[]");
      });
      await new Promise<void>((resolve) => donor!.listen(0, "127.0.0.1", resolve));
      cleanups.push(async () => rmSync(workspace, { recursive: true, force: true }));

      const address = donor.address();
      if (!address || typeof address === "string")
        throw new Error("Fixture donor has no TCP address");
      const donorUrl = `http://127.0.0.1:${address.port}`;
      const snapshot = await readArrSnapshot(
        new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }),
        { app: "radarr", url: donorUrl, apiKey: "fixture-api-key" }
      );
      expect(snapshot.source).toEqual({
        app: "radarr",
        version: "5.0-fixture",
        location: donorUrl,
      });
      expect(snapshot.movies).toEqual([{ id: 42, tmdbId: 603, title: "The exact fixture" }]);
      expect(donorRequests.length).toBeGreaterThan(1);
      expect(donorRequests.every((request) => request.method === "GET")).toBe(true);

      const context = await createSqliteTestDb();
      cleanups.push(context.cleanup);
      const config = loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: workspace,
        MEDIARR_LOG_LEVEL: "error",
      });
      const db = context.handle.db;
      await ensureDefaultRepresentations(db, { movie: movieRoot, series: seriesRoot });
      const profile = (await new RepresentationProfileRepository(db).defaultFor("movie"))!;
      const movieId = await new MovieRepository(db).create({
        title: "Takeover rehearsal",
        year: 2026,
      });
      const movie = (await new MovieRepository(db).get(movieId))!;
      const representationSlotId = await new MovieRepresentationRepository(db).ensureSlot({
        editionId: movie.editions[0]!.id,
        slotKey: "default",
        rootFolderId: profile.slots[0]!.rootFolderId,
        monitored: true,
      });

      const clientId = "rehearsal-client";
      const externalId = "donor-job-9f2a";
      const observationId = `${clientId}:${externalId}`;
      const now = nowIso();
      await db
        .insertInto("download_clients")
        .values({
          id: clientId,
          name: "Read-only fixture client",
          kind: "rehearsal",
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
      const calls = { connection: 0, queue: 0, add: 0 };
      const registry = new AdapterRegistry();
      registry.register({
        kind: "rehearsal",
        capabilities: capabilityTable("torrent", { reportsOutputPath: true }),
        testConnection: async () => {
          calls.connection++;
          return { ok: true, version: "fixture-client-1" };
        },
        getJobs: async (): Promise<ClientJob[]> => {
          calls.queue++;
          return [
            {
              externalId,
              name: "Donor-owned job",
              state: "downloading",
              progress: 0.5,
              downloadedBytes: 50,
              sizeBytes: 100,
              uploadedBytes: 0,
              ratio: 0,
              seedingTimeSeconds: 0,
              etaSeconds: 60,
              category: "radarr",
              tags: ["radarr"],
              savePath: "/donor/downloads",
              contentPath: "/donor/downloads/donor-job-9f2a",
              seeding: false,
              errorMessage: null,
            },
          ];
        },
        add: async () => {
          calls.add++;
          throw new Error("The rehearsal must never add a download");
        },
      });

      const observed = await observeDownloadClients(db, registry, undefined, {
        safeMessage: (error) => (error instanceof Error ? error.message : String(error)),
      });
      expect(observed).toMatchObject([
        { clientId, state: "healthy", jobs: 1, ownership: { donor: 1 } },
      ]);
      expect(calls).toEqual({ connection: 1, queue: 1, add: 0 });
      const initialObservation = await db
        .selectFrom("download_client_observed_jobs")
        .selectAll()
        .where("id", "=", observationId)
        .executeTakeFirstOrThrow();
      expect(initialObservation).toMatchObject({
        id: observationId,
        client_id: clientId,
        external_id: externalId,
        ownership: "donor",
        grab_id: null,
      });

      const takeover = new MigrationTakeoverService(db, config, async () => ({
        verdict: "ok", summary: "Fixture download mapping was validated",
        mappings: [], observed: [], jobsInspected: 1, observedTruncated: false,
        mappingListRejected: false,
      }));
      await db
        .insertInto("app_settings")
        .values({
          key: "runtime.denyAllSideEffects",
          value: "1",
          updated_at: nowIso(),
        })
        .onConflict((oc) => oc.column("key").doUpdateSet({
          value: (eb) => eb.ref("excluded.value"),
          updated_at: (eb) => eb.ref("excluded.updated_at"),
        }))
        .execute();
      expect(await takeover.state()).toMatchObject({
        mode: "observe",
        version: 0,
        reportId: null,
      });
      const jobsBeforeControls = await db.selectFrom("jobs").selectAll().execute();
      const fileOperationsBeforeControls = await db
        .selectFrom("file_operations")
        .selectAll()
        .execute();
      const movieRootBeforeControls = snapshotRoot(movieRoot);
      const seriesRootBeforeControls = snapshotRoot(seriesRoot);
      const adoption = new DownloadAdoptionService(db);
      const adoptionPreview = await adoption.preview({
        observationId,
        clientId,
        externalId,
        resourceRef: `movie:${movieId}`,
        representationSlotId,
      });
      const adoptionResult = await adoption.apply(adoptionPreview.reportId, "rehearsal-adopt");
      const adoptedObservation = await db
        .selectFrom("download_client_observed_jobs")
        .selectAll()
        .where("id", "=", observationId)
        .executeTakeFirstOrThrow();
      const adoptedGrab = await db
        .selectFrom("grabs")
        .selectAll()
        .where("id", "=", adoptionResult.grabId)
        .executeTakeFirstOrThrow();
      expect(adoptedObservation).toMatchObject({
        id: observationId,
        client_id: clientId,
        external_id: externalId,
        ownership: "mediarr",
        grab_id: adoptionResult.grabId,
      });
      expect(adoptedGrab).toMatchObject({
        id: adoptionResult.grabId,
        download_client_id: clientId,
        external_client_job_id: externalId,
        resource_ref: `movie:${movieId}`,
      });
      expect(calls).toEqual({ connection: 1, queue: 1, add: 0 });
      expect(await db.selectFrom("jobs").selectAll().execute()).toEqual(jobsBeforeControls);
      expect(await db.selectFrom("file_operations").selectAll().execute()).toEqual(
        fileOperationsBeforeControls
      );

      const shadow = await takeover.preview("shadow");
      expect(shadow.blockers).toEqual([]);
      expect(await takeover.transition(shadow.reportId, 0, "rehearsal-shadow")).toMatchObject({
        mode: "shadow",
        version: 1,
      });
      const partialBackup = await createBackup(db, config);
      const partial = await takeover.preview("partial", {
        configurationReportIds: [],
        fileReportIds: [],
        backupName: partialBackup.name,
        donorsStopped: true,
        scope: {
          version: 2,
          domain: "movie",
          rootFolderIds: [profile.slots[0]!.rootFolderId!],
          selections: [{ resourceRef: `movie:${movieId}`, slotKey: "default" }],
        },
      });
      expect(partial.blockers).toEqual([]);
      const partialState = await takeover.transition(partial.reportId, 1, "rehearsal-partial");
      expect(partialState).toMatchObject({
        mode: "partial",
        version: 2,
        scope: {
          version: 2,
          domain: "movie",
          rootFolderIds: [profile.slots[0]!.rootFolderId!],
          selections: [{ resourceRef: `movie:${movieId}`, slotKey: "default" }],
          roots: [
            expect.objectContaining({
              id: profile.slots[0]!.rootFolderId!,
              path: path.resolve(movieRoot),
            }),
          ],
          resourcePins: [
            expect.objectContaining({
              resourceRef: `movie:${movieId}`,
              slotKey: "default",
              rootFolderId: profile.slots[0]!.rootFolderId!,
            }),
          ],
        },
      });
      expect(await takeover.state()).toEqual(partialState);
      expect(
        (
          await db
            .selectFrom("app_settings")
            .select("value")
            .where("key", "=", "runtime.denyAllSideEffects")
            .executeTakeFirstOrThrow()
        ).value
      ).toBe("1");

      const evidenceTime = nowIso();
      const configurationReportId = "rehearsal-config-apply";
      const fileReportId = "rehearsal-files-apply";
      await db
        .insertInto("migration_reports")
        .values([
          {
            id: configurationReportId,
            source_app: snapshot.source.app,
            source_version: snapshot.source.version,
            source_location: snapshot.source.location,
            mode: "apply",
            plan: JSON.stringify({
              source: snapshot.source,
              capturedMovies: snapshot.movies.length,
              connections: [],
            }),
            result: JSON.stringify({ failed: [], created: 0 }),
            created_at: evidenceTime,
            plan_hash: null,
          },
          {
            id: fileReportId,
            source_app: snapshot.source.app,
            source_version: snapshot.source.version,
            source_location: snapshot.source.location,
            mode: "files-apply",
            plan: JSON.stringify({
              counts: {
                unverifiable: 0,
                missingOnDisk: 0,
                unmatchedItem: 0,
                unmatchedEpisode: 0,
                unmatchedTrack: 0,
                markedMissing: 0,
                sizeMismatch: 0,
              },
              unmountedRoots: [],
            }),
            result: JSON.stringify({ failed: [] }),
            created_at: evidenceTime,
            plan_hash: null,
          },
        ])
        .execute();
      const fullBackup = await createBackup(db, config);
      const drill = await restoreDrill(config, fullBackup.name);
      expect(drill.ok).toBe(true);
      recordRestoreDrill(config, fullBackup.name, drill);
      const full = await takeover.preview("full", {
        configurationReportIds: [configurationReportId],
        fileReportIds: [fileReportId],
        backupName: fullBackup.name,
        donorsStopped: true,
      });
      expect(full.blockers).toEqual([]);
      expect(await takeover.transition(full.reportId, 2, "rehearsal-full")).toMatchObject({
        mode: "full",
        version: 3,
      });
      expect(
        (
          await db
            .selectFrom("app_settings")
            .select("value")
            .where("key", "=", "runtime.denyAllSideEffects")
            .executeTakeFirstOrThrow()
        ).value
      ).toBe("0");

      expect(await takeover.rollback(3, "rehearsal-rollback")).toMatchObject({
        mode: "observe",
        version: 4,
      });
      expect(
        (
          await db
            .selectFrom("app_settings")
            .select("value")
            .where("key", "=", "runtime.denyAllSideEffects")
            .executeTakeFirstOrThrow()
        ).value
      ).toBe("1");
      const reobserved = await observeDownloadClients(db, registry, undefined, {
        safeMessage: (error) => (error instanceof Error ? error.message : String(error)),
      });
      expect(reobserved).toMatchObject([
        {
          clientId,
          state: "healthy",
          jobs: 1,
          ownership: { mediarr: 1, donor: 0, unknown: 0 },
        },
      ]);
      const finalObservation = await db
        .selectFrom("download_client_observed_jobs")
        .selectAll()
        .where("id", "=", observationId)
        .executeTakeFirstOrThrow();
      expect(finalObservation).toMatchObject({
        id: observationId,
        client_id: clientId,
        external_id: externalId,
        ownership: "mediarr",
        grab_id: adoptionResult.grabId,
      });
      expect(await db.selectFrom("jobs").selectAll().execute()).toEqual(jobsBeforeControls);
      expect(await db.selectFrom("file_operations").selectAll().execute()).toEqual(
        fileOperationsBeforeControls
      );
      expect(snapshotRoot(movieRoot)).toEqual(movieRootBeforeControls);
      expect(snapshotRoot(seriesRoot)).toEqual(seriesRootBeforeControls);
      expect(calls).toEqual({ connection: 2, queue: 2, add: 0 });
      expect(donorRequests.every((request) => request.method === "GET")).toBe(true);
    } finally {
      if (donor?.listening) await new Promise<void>((resolve) => donor!.close(() => resolve()));
    }
  });
});
