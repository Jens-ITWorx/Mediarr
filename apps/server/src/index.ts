import { mkdirSync } from "node:fs";
import { loadConfig } from "@mediarr/config";
import { createDb } from "@mediarr/database";
import { prepareDatabase } from "./services/upgrade.js";
import { restoreRollbackPointIfNeeded } from "./services/rollbackPoint.js";
import { resolveBuildInfo } from "./services/build-info.js";
import { recordRunningRevision } from "./services/revisionHistory.js";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { activateBootstrapRestore } from "./services/bootstrapRestore.js";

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
