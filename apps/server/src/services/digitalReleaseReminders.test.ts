import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { IdentityRepository, MovieRepository } from "@mediarr/domain";
import { nowIso, type Db } from "@mediarr/database";
import { readDigitalReleaseSettings, recordedDigitalDate, saveDigitalReleaseSettings, sweepDigitalReleaseReminders } from "./digitalReleaseReminders.js";

const authorize = async (trx: Db) => { if (!trx.isTransaction) throw new Error("Missing owning transaction"); };
async function seed(db: Db, day: string) {
  const movie = await new MovieRepository(db).create({ title: "Release fixture", monitored: true, status: "released" });
  await new IdentityRepository(db).setExternalAlias(movie, { provider: "tmdb", namespace: "movie", value: "42" });
  await db.insertInto("metadata_fields").values({ identity_id: movie, field: "availability", value: JSON.stringify([{ region: "BE", type: 4, date: day }]), source_provider: "tmdb", source_id: "42", fetched_at: nowIso(), confidence: 1, locked: 0, locked_at: null, stale: 0 }).execute();
  const target = randomUUID(), at = nowIso();
  await db.insertInto("notification_targets").values({ id: target, kind: "webhook", name: "Fixture target", settings: JSON.stringify({ url: "https://fixture.invalid/webhook" }), events: '["*"]', enabled: 1, created_at: at, updated_at: at, health: "unknown", consecutive_failures: 0, last_success_at: null, last_failure_at: null, last_error: null }).execute();
  await db.insertInto("notification_rules").values({ id: randomUUID(), target_id: target, name: "Release fixture", enabled: 1, priority: 0, event_classes: '["DIGITAL_RELEASE_REMINDER"]', min_severity: "info", domains: '["movie"]', user_id: null, quiet_hours: null, quiet_hours_bypass_critical: 0, group_window_seconds: 300, digest: 0, created_at: at, updated_at: at }).execute();
  return movie;
}
it("uses a real regional digital date, rejecting cinema/worldwide/invalid date substitutions", () => {
  const raw = JSON.stringify([{ region: "US", type: 4, date: "2026-11-15" }, { region: "BE", type: 3, date: "2026-11-16" }, { region: "BE", type: 4, date: "2026-11-17T00:00:00.000Z" }]);
  expect(recordedDigitalDate(raw, "BE")).toBe("2026-11-17"); expect(recordedDigitalDate(raw, "NL")).toBeNull();
  expect(recordedDigitalDate('[{"region":"BE","type":4,"date":"2026-02-30"}]', "BE")).toBeNull();
});
it("atomically records one reminder/outbox across retries and rolls back all notification work if current authority is lost", async () => {
  const ctx = await createSqliteTestDb(), db = ctx.handle.db;
  try {
    const day = nowIso().slice(0, 10); await seed(db, day);
    expect(await sweepDigitalReleaseReminders(db, { authorize })).toMatchObject({ queued: 0, scanned: 0 });
    const baseline = await readDigitalReleaseSettings(db), configured = await saveDigitalReleaseSettings(db, { enabled: true, region: "BE", expectedRevision: baseline.revision }, authorize);
    await expect(saveDigitalReleaseSettings(db, { enabled: false, region: "BE", expectedRevision: baseline.revision }, authorize)).rejects.toThrow("changed");
    let calls = 0;
    await expect(sweepDigitalReleaseReminders(db, { authorize: async trx => { await authorize(trx); if (++calls === 2) throw new Error("authority revoked before commit"); } })).rejects.toThrow("revoked");
    expect(await db.selectFrom("outbox").selectAll().execute()).toEqual([]); expect(await db.selectFrom("notification_incidents").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("config_docs").selectAll().where("kind", "=", "digital-release-reminder").execute()).toEqual([]);
    expect(await sweepDigitalReleaseReminders(db, { authorize })).toMatchObject({ queued: 1, due: 1 });
    expect(await sweepDigitalReleaseReminders(db, { authorize })).toMatchObject({ queued: 0, alreadyRecorded: 1 });
    const outbox = await db.selectFrom("outbox").selectAll().execute(); expect(outbox).toHaveLength(1);
    expect(JSON.parse(outbox[0]!.payload).message.body).toContain("does not prove no indexer release exists");
    expect((await readDigitalReleaseSettings(db)).revision).toBe(configured.revision);
  } finally { await ctx.cleanup(); }
});
it("does not consume a date while unrouted and refuses stale or wrong canonical provider evidence", async () => {
  const ctx = await createSqliteTestDb(), db = ctx.handle.db;
  try {
    const movie = await seed(db, nowIso().slice(0, 10)), baseline = await readDigitalReleaseSettings(db);
    await saveDigitalReleaseSettings(db, { enabled: true, region: "BE", expectedRevision: baseline.revision }, authorize);
    await db.updateTable("notification_rules").set({ enabled: 0 }).execute();
    expect(await sweepDigitalReleaseReminders(db, { authorize })).toMatchObject({ unrouted: 1, queued: 0 });
    expect(await db.selectFrom("config_docs").selectAll().where("kind", "=", "digital-release-reminder").execute()).toEqual([]);
    await db.updateTable("notification_rules").set({ enabled: 1 }).execute();
    await db.updateTable("metadata_fields").set({ stale: 1 }).where("identity_id", "=", movie).execute();
    expect(await sweepDigitalReleaseReminders(db, { authorize })).toMatchObject({ due: 0 });
    await db.updateTable("metadata_fields").set({ stale: 0, source_id: "wrong-binding" }).where("identity_id", "=", movie).execute();
    expect(await sweepDigitalReleaseReminders(db, { authorize })).toMatchObject({ due: 0 });
    expect(await db.selectFrom("outbox").selectAll().execute()).toEqual([]);
  } finally { await ctx.cleanup(); }
});
