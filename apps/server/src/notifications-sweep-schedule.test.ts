import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { readDigitalReleaseSettings } from "./services/digitalReleaseReminders.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let ctx: TestDbContext | undefined;
let runtime: Runtime | undefined;
let dir: string | undefined;

afterEach(async () => {
  await runtime?.stop();
  await ctx?.cleanup();
  if (dir) rmSync(dir, { recursive: true, force: true });
  runtime = undefined;
  ctx = undefined;
  dir = undefined;
});

// Digest-mode notification rules are only delivered by the notifications sweep. It used to be
// scheduled only when digital release reminders were on or after a deferring event, so a healthy
// install could hold digest incidents forever.
it("schedules the notification sweep at start even with digital release reminders off", async () => {
  ctx = await createSqliteTestDb();
  dir = mkdtempSync(path.join(tmpdir(), "mediarr-notification-sweep-"));
  const db = ctx.handle.db;
  runtime = createRuntime(db, { dataDir: dir, pollMs: 25 });
  expect((await readDigitalReleaseSettings(db)).enabled).toBe(false);
  await runtime.start();
  const schedule = await db
    .selectFrom("job_schedules")
    .select(["job_type", "enabled", "schedule"])
    .where("name", "=", "notifications-sweep")
    .executeTakeFirst();
  expect(schedule).toMatchObject({ job_type: "notifications.sweep", enabled: 1 });
  expect(JSON.parse(schedule!.schedule)).toMatchObject({ kind: "interval", everyMs: 60_000 });
});
