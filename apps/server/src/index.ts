import { mkdirSync } from "node:fs";
import { loadConfig } from "@mediarr/config";
import { createDb } from "@mediarr/database";
import { IdentityRepository } from "@mediarr/domain";
import { prepareDatabase } from "./services/upgrade.js";
import { cleanupRestoreDrillScratch } from "./services/backup.js";
import { restoreRollbackPointIfNeeded } from "./services/rollbackPoint.js";
import { resolveBuildInfo } from "./services/build-info.js";
import { recordRunningRevision } from "./services/revisionHistory.js";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { activateBootstrapRestore } from "./services/bootstrapRestore.js";
import { ensureBuiltinGetComics } from "./services/builtinGetComics.js";
import { mergeSwitchGameParts } from "./services/switchGames.js";
import { relinkEpisodeFilesByTitle } from "./services/episodeTitleRelink.js";
import { mergeDiscFolderEditions, reportHeldDiscFolders } from "./services/musicDiscFolders.js";

/** Below Docker's default ten-second stop grace period. */
const SHUTDOWN_DEADLINE_MS = 8_000;

async function main(): Promise<void> {
  const config = loadConfig();
  mkdirSync(config.dataDir, { recursive: true });
  // Confirmed first-run restoration precedes every live handle, upgrade and worker.
  const bootstrapRestore = await activateBootstrapRestore(config);
  if (bootstrapRestore.restored) console.log("Confirmed first-run configuration restore activated in Observe mode");

  // A rolled-back image meets the schema of the failed newer build: restore the recorded
  // pre-migration snapshot instead of staying down (see services/rollbackPoint.ts).
  const rollback = await restoreRollbackPointIfNeeded(config, { enabled: config.rollbackRestore === true });
  if (rollback.restored) {
    console.warn(
      `rollback restore: this build does not know ${rollback.unknown.length} applied migrations; restored the ` +
        `pre-migration snapshot ${rollback.backupName}. The newer database was kept as ${rollback.setAside}.`
    );
  }

  // Restore-drill copies left by a process that stopped mid-drill; nothing drills before the
  // runtime starts, so every one of them is stale. Best effort.
  await cleanupRestoreDrillScratch(config, 0).catch(() => 0);

  const dbHandle = createDb(config);
  const upgrade = await prepareDatabase(dbHandle, config, { revision: resolveBuildInfo().revision ?? null });
  if (upgrade.pending.length > 0) {
    console.log(
      `schema upgraded: +${upgrade.pending.length} migrations` +
        (upgrade.backupName ? ` (pre-migration backup: ${upgrade.backupName})` : "")
    );
  }

  // ST112: remember the revision that runs now (and the backup made before it migrated), so the
  // update center can show the way back. Best effort: it never blocks the start.
  await recordRunningRevision(dbHandle.db, resolveBuildInfo(), upgrade.backupName).catch(() => undefined);

  const runtime = createRuntime(dbHandle.db, {
    appConfig: config,
    dataDir: config.dataDir,
    masterKey: config.secretKey.reveal(),
    ...(config.secretKeyPrevious ? { previousMasterKeys: [config.secretKeyPrevious.reveal()] } : {}),
  });
  // The restore is part of the audit trail of the database that now runs. Best effort.
  if (rollback.restored) {
    await runtime.events
      .append("system.rollback_restored", {
        payload: {
          backupName: rollback.backupName,
          setAside: rollback.setAside,
          unknownMigrations: rollback.unknown,
        },
      })
      .catch(() => undefined);
  }
  // Comics need no setup: GetComics is Mediarr's own source and download client. Best effort.
  await ensureBuiltinGetComics(dbHandle.db, config.dataDir).catch((error: unknown) =>
    console.warn(`GetComics setup skipped: ${error instanceof Error ? error.message : String(error)}`)
  );
  // Albums filed in disc folders were once split into one edition per disc; join them. Database
  // only, safe to repeat. Best effort.
  try {
    const report = await mergeDiscFolderEditions(dbHandle.db);
    if (report.merged || report.held)
      console.info(`Music disc editions: ${JSON.stringify({ ...report, heldAlbums: report.heldAlbums.length })}`);
    await reportHeldDiscFolders(runtime.attention, report);
  } catch (error) {
    console.warn(`Music disc edition repair skipped: ${error instanceof Error ? error.message : String(error)}`);
  }
  // Switch updates and DLC were once listed as games of their own. Best effort, safe to repeat.
  try {
    const report = await mergeSwitchGameParts(dbHandle.db);
    if (report.merged || report.held) console.info(`Switch game parts: ${JSON.stringify(report)}`);
  } catch (error) {
    console.warn(`Switch game repair skipped: ${error instanceof Error ? error.message : String(error)}`);
  }
  // Sonarr files were once linked by episode number, which differs between TheTVDB and TMDB for some
  // series. The title in the file name moves them to their episode. Best effort, safe to repeat.
  try {
    const report = await relinkEpisodeFilesByTitle(dbHandle.db);
    if (report.moved || report.held) console.info(`Episode files relinked by title: ${JSON.stringify(report)}`);
  } catch (error) {
    console.warn(`Episode title relink skipped: ${error instanceof Error ? error.message : String(error)}`);
  }
  // Films in one collection were once recorded as conflicting titles. Best effort, safe to repeat.
  try {
    const closed = await new IdentityRepository(dbHandle.db).closeReferenceConflicts();
    if (closed) console.info(`Identity conflicts closed for shared references: ${closed}`);
  } catch (error) {
    console.warn(`Identity conflict cleanup skipped: ${error instanceof Error ? error.message : String(error)}`);
  }
  const app = await buildApp({ config, dbHandle, runtime });
  await runtime.start();

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return; // a second signal does not start a second teardown
    stopping = true;
    app.log.info({ signal }, "shutting down");
    // Docker kills the container ten seconds after the signal. Whatever still hangs by then must
    // not keep the database from being closed cleanly.
    const deadline = setTimeout(() => {
      app.log.warn({ signal }, "shutdown deadline reached; closing the database and exiting");
      void dbHandle
        .destroy()
        .catch(() => undefined)
        .finally(() => process.exit(0));
    }, SHUTDOWN_DEADLINE_MS);
    deadline.unref();
    await runtime.stop();
    await app.close();
    await dbHandle.destroy();
    clearTimeout(deadline);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  await app.listen({ host: config.host, port: config.port });
}

main().catch((err) => {
  console.error("Mediarr failed to start:", err);
  process.exit(1);
});
