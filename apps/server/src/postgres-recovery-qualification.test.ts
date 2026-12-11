import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { createPostgresTestDb } from "@mediarr/database/testing";
import { loadConfig } from "@mediarr/config";
import { MovieRepository } from "@mediarr/domain";
import { ProviderCredentialStore } from "@mediarr/metadata";
import { JobEngine } from "@mediarr/jobs";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createBackup, verifyBackup } from "./services/backup.js";
import { importArchive, type DrArchive } from "./services/dr.js";

it.skipIf(!process.env.TEST_POSTGRES_URL)(
  "PostgreSQL backup restores into a fresh app with login, library identity, jobs and encrypted credentials",
  async () => {
    const source = (await createPostgresTestDb())!;
    const target = (await createPostgresTestDb())!;
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-pg-fresh-app-"));
    const key = "synthetic-postgres-recovery-key-32-characters";
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: path.join(dir, "source"),
      MEDIARR_LOG_LEVEL: "error",
      MEDIARR_DB_DRIVER: "postgres",
      MEDIARR_DB_POSTGRES_URL: process.env.TEST_POSTGRES_URL,
    });
    const targetConfig = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: path.join(dir, "target"),
      MEDIARR_LOG_LEVEL: "error",
      MEDIARR_DB_DRIVER: "postgres",
      MEDIARR_DB_POSTGRES_URL: process.env.TEST_POSTGRES_URL,
    });
    const runtime = createRuntime(source.handle.db, { dataDir: config.dataDir, masterKey: key });
    const restoredRuntime = createRuntime(target.handle.db, {
      dataDir: targetConfig.dataDir,
      masterKey: key,
    });
    const app = await buildApp({
      config,
      dbHandle: source.handle,
      runtime,
      webDistDir: path.join(dir, "no-web"),
    });
    let restored: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      await app.ready();
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "recovery-fixture", password: "fixture-restored-login-password" },
      });
      expect(setup.statusCode, setup.body).toBe(200);
      const id = await new MovieRepository(source.handle.db).create({
        title: "PostgreSQL restored identity",
        year: 2026,
      });
      const jobId = await new JobEngine(source.handle.db).enqueue(
        "recovery.fixture.pending",
        { resourceRef: `movie:${id}` },
        { idempotencyKey: "recovery-fixture-job" }
      );
      await new ProviderCredentialStore(source.handle.db, () => undefined, runtime.secretBox!).set(
        "tmdb",
        { TMDB_API_KEY: "synthetic-offline-provider-credential" }
      );
      expect((await runtime.secretsKey!.validate()).state).toBe("ok");
      const backup = await createBackup(source.handle.db, config);
      expect((await verifyBackup(config, backup.name)).ok).toBe(true);
      const archiveText = readFileSync(path.join(config.dataDir, "backups", backup.dbFile), "utf8");
      expect(archiveText).not.toContain("synthetic-offline-provider-credential");
      await importArchive(target.handle.db, "postgres", JSON.parse(archiveText) as DrArchive);
      restored = await buildApp({
        config: targetConfig,
        dbHandle: target.handle,
        runtime: restoredRuntime,
        webDistDir: path.join(dir, "no-web"),
      });
      await restored.ready();
      const login = await restored.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { username: "recovery-fixture", password: "fixture-restored-login-password" },
      });
      expect(login.statusCode, login.body).toBe(200);
      const cookie = `mediarr_session=${login.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
      const movie = await restored.inject({
        method: "GET",
        url: `/api/v1/movies/${id}`,
        headers: { cookie },
      });
      expect(movie.statusCode, movie.body).toBe(200);
      expect(movie.body).toContain("PostgreSQL restored identity");
      expect(
        (
          await target.handle.db
            .selectFrom("jobs")
            .selectAll()
            .where("id", "=", jobId)
            .executeTakeFirstOrThrow()
        ).payload
      ).toContain(id);
      expect((await restoredRuntime.secretsKey!.validate()).state).toBe("ok");
      expect(
        await new ProviderCredentialStore(
          target.handle.db,
          () => undefined,
          restoredRuntime.secretBox!
        ).resolve("tmdb", "TMDB_API_KEY")
      ).toBe("synthetic-offline-provider-credential");
    } finally {
      await restoredRuntime.stop();
      await runtime.stop();
      await restored?.close();
      await app.close();
      await target.cleanup();
      await source.cleanup();
      rmSync(dir, { recursive: true, force: true });
    }
  }
);
