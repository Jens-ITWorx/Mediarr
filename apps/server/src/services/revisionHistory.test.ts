import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { readRevisionHistory, recordRunningRevision } from "./revisionHistory.js";
import { rollbackFromHistory } from "./updates.js";

let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

const A = "a".repeat(40);
const B = "b".repeat(40);

describe("ST112 revision history and the way back", () => {
  it("records each new revision once, newest first, with its pre-migration backup", async () => {
    const db = ctx.handle.db;
    await recordRunningRevision(db, { revision: "unknown", version: null }, null);
    expect(await readRevisionHistory(db)).toEqual([]);
    await recordRunningRevision(db, { revision: A, version: "0.0.0-dev" }, null, "2026-11-01T00:00:00.000Z");
    await recordRunningRevision(db, { revision: A, version: "0.0.0-dev" }, null, "2026-11-02T00:00:00.000Z");
    await recordRunningRevision(db, { revision: B, version: "0.0.0-dev" }, "backup-b", "2026-11-03T00:00:00.000Z");
    const history = await readRevisionHistory(db);
    expect(history.map((entry) => [entry.revision, entry.preMigrationBackup])).toEqual([
      [B, "backup-b"],
      [A, null],
    ]);

    const backups = [
      { name: "backup-new", createdAt: "2026-11-04T00:00:00.000Z", schemaVersion: "0292" },
      { name: "backup-b", createdAt: "2026-11-03T00:00:00.000Z", schemaVersion: "0291" },
    ];
    // the running revision migrated: the way back names its pre-migration backup and the old revision
    expect(rollbackFromHistory(history, backups)).toEqual({
      previousVersion: A.slice(0, 8),
      backupName: "backup-b",
      backupCreatedAt: "2026-11-03T00:00:00.000Z",
      backupSchemaVersion: "0291",
    });
    // without a migration the newest backup (same schema) is the reference
    const sameSchema = [{ ...history[0]!, preMigrationBackup: null }, history[1]!];
    expect(rollbackFromHistory(sameSchema, backups)?.backupName).toBe("backup-new");
    // nothing to go back to with a single revision
    expect(rollbackFromHistory([history[1]!], backups)).toBeNull();
  });
});
