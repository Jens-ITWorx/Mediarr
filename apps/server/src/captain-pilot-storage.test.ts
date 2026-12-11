import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import * as fileStorage from "@mediarr/storage";
import { expect, it, vi } from "vitest";
import * as storage from "./services/captainPilotStorage.js";
import { MigrationExecution } from "./services/migrationExecution.js";
import * as migrationScope from "./services/migrationScope.js";
import { createRuntime } from "./services/runtime.js";

it("requires explicit activation with the exact read-only library registration", () => {
  const env = { MEDIARR_ENV: "test", MEDIARR_SECRET_KEY: "a".repeat(64) };
  expect(loadConfig(env).captainPilotWrites).toBe(false);
  expect(() => loadConfig({ ...env, MEDIARR_CAPTAIN_PILOT_WRITES: "1" })).toThrow(/read-only/);
  expect(
    loadConfig({
      ...env,
      MEDIARR_CAPTAIN_PILOT_WRITES: "1",
      MEDIARR_MEDIA_ROOTS_READ_ONLY: "1",
      MEDIARR_MOVIE_ROOT: "/Films",
    }).captainPilotWrites
  ).toBe(true);
});

it("keeps the runtime mutation guard closed while the pilot topology is installed", async () => {
  const fixture = await createSqliteTestDb();
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-captain-guard-"));
  const runtime = createRuntime(fixture.handle.db, {
    dataDir: dir,
    appConfig: { allowPrivateHosts: [], mediaRootsReadOnly: true, captainPilotWrites: true },
  });
  try {
    await runtime.mode.setObserve(false);
    expect(
      (await runtime.effectBroker.authorize("FILESYSTEM_WRITE", "import.execute")).granted
    ).toBe(false);
    expect(
      (await runtime.effectBroker.authorize("FILESYSTEM_DESTRUCTIVE", "library.rename")).granted
    ).toBe(false);
  } finally {
    await runtime.stop();
    await fixture.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

it("fences the opted-in mount to the exact Partial title, slot and current child bind", async () => {
  const fixture = await createSqliteTestDb();
  const db = fixture.handle.db;
  const {
    CAPTAIN_MOVIE_REF: resourceRef,
    CAPTAIN_SLOT: slotKey,
    CAPTAIN_LIBRARY: library,
    CAPTAIN_LEAF: leaf,
  } = storage;
  const grabId = randomUUID();
  const resource: migrationScope.MigrationScopeResource = {
    resourceRef,
    slotKey,
    domain: "movie",
    profileId: "profile",
    rootFolderId: "films",
    rootPath: library,
    rootRealPath: library,
  };
  const scope: migrationScope.MigrationScope = {
    version: 2,
    domain: "movie",
    rootFolderIds: ["films"],
    selections: [{ resourceRef, slotKey }],
    roots: [{ id: "films", path: library, realPath: library, deviceId: "1", inode: "2" }],
    resourcePins: [resource],
  };
  const now = nowIso();
  const setting = "migration.takeover.state";
  const state = (mode: "partial" | "observe", review = scope) =>
    JSON.stringify({ mode, version: mode === "partial" ? 1 : 2, scope: review });
  const mount = vi.spyOn(storage, "observeCaptainPilotMount").mockResolvedValue("reviewed-mount");
  const resolve = vi
    .spyOn(migrationScope, "resolveMigrationScopeResource")
    .mockResolvedValue(resource);
  const destinations = vi
    .spyOn(migrationScope, "validateMigrationScopeDestinations")
    .mockResolvedValue(resource);
  const containment = vi.spyOn(fileStorage, "captureTargetContainment").mockResolvedValue({
    rootPath: leaf,
    rootRealPath: leaf,
    rootDeviceId: "1",
    rootInode: "3",
    relativePath: "film.mkv",
    targetPath: leaf + "/film.mkv",
  });
  try {
    await db
      .insertInto("app_settings")
      .values({ key: setting, value: state("partial"), updated_at: now })
      .execute();
    const denyAll = "runtime.denyAllSideEffects";
    await db
      .insertInto("app_settings")
      .values({ key: denyAll, value: "1", updated_at: now })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" }))
      .execute();
    await db
      .insertInto("grabs")
      .values({
        id: grabId,
        release_title: "Synthetic film",
        resource_ref: resourceRef,
        indexer_id: null,
        download_client_id: null,
        external_client_job_id: null,
        status: "completed",
        grabbed_at: now,
        completed_at: now,
        import_plan_id: null,
        correlation_id: grabId,
        stall_strikes: null,
        last_progress: null,
        last_progress_at: null,
        failure_reason: null,
        output_path: null,
        representation_slot: slotKey,
        idempotency_key: grabId,
      })
      .execute();
    const execution = new MigrationExecution(db, undefined, true);
    expect(await new MigrationExecution(db).captainPilotAvailable(resourceRef, slotKey)).toBe(
      false
    );
    expect(await execution.captainPilotAvailable("movie:unreviewed", slotKey)).toBe(false);
    expect(await execution.captainPilotAvailable(resourceRef, "unreviewed")).toBe(false);
    expect(await execution.captainPilotAvailable(resourceRef, slotKey)).toBe(true);
    await expect(execution.runResource(resourceRef, slotKey, async () => true)).rejects.toThrow();
    await execution.runCaptainPilot(resourceRef, slotKey, async () => {
      expect(await execution.allows("download.add", "acquire")).toBe(true);
      expect(await execution.verifyTarget(leaf)).toBe(false);
    });
    await execution.runJob("import.grab", { grabId }, async () => {
      expect(await execution.verifyTarget(leaf)).toBe(true);
      expect(await execution.verifyTarget(leaf + "/film.mkv")).toBe(true);
      expect(containment).toHaveBeenCalledWith(leaf, leaf + "/film.mkv");
      expect(await execution.verifyTarget(library + "/another title/film.mkv")).toBe(false);
      expect(await execution.verifyTarget(leaf + "-other/film.mkv")).toBe(false);
      expect(await execution.verifyTarget(leaf + "/../another title/film.mkv")).toBe(false);
      mount.mockResolvedValue("replacement-mount");
      expect(await execution.verifyTarget(leaf)).toBe(false);
      mount.mockResolvedValue("reviewed-mount");
      await db.updateTable("app_settings").set({ value: "0" }).where("key", "=", denyAll).execute();
      expect(await execution.verifyTarget(leaf)).toBe(false);
      await db.updateTable("app_settings").set({ value: "1" }).where("key", "=", denyAll).execute();
      await db
        .updateTable("app_settings")
        .set({ value: state("observe") })
        .where("key", "=", setting)
        .execute();
      expect(await execution.verifyTarget(leaf)).toBe(false);
    });
    expect(await execution.captainPilotAvailable(resourceRef, slotKey)).toBe(false);
  } finally {
    mount.mockRestore();
    resolve.mockRestore();
    destinations.mockRestore();
    containment.mockRestore();
    await fixture.cleanup();
  }
});
