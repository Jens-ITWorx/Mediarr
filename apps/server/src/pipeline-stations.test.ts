import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pipelineStationsResponseSchema } from "@mediarr/contracts";
import { ACTIVE_GRAB_STATUSES } from "@mediarr/contracts/list-responses";
import type { Db, GrabsTable } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import {
  countWanted,
  IMPORT_OVERDUE_MS,
  readPipelineStations,
  settleWantedTotal,
} from "./services/pipelineStations.js";
import { listHeldAcquisitions } from "./services/acquisitionHolds.js";
import { listWanted } from "./services/wanted.js";

const NOW = Date.parse("2026-12-14T12:00:00.000Z");
let ctx: TestDbContext;
let db: Db;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  db = ctx.handle.db;
});
afterEach(async () => {
  await settleWantedTotal(db);
  await ctx.cleanup();
});

async function grab(over: Partial<GrabsTable>): Promise<void> {
  const id = randomUUID();
  await db
    .insertInto("grabs")
    .values({
      id,
      release_title: "Dune.2021.1080p",
      resource_ref: "movie:m1",
      indexer_id: null,
      download_client_id: null,
      external_client_job_id: null,
      status: "downloading",
      grabbed_at: new Date(NOW).toISOString(),
      completed_at: null,
      import_plan_id: null,
      correlation_id: randomUUID(),
      stall_strikes: 0,
      last_progress: null,
      last_progress_at: null,
      failure_reason: null,
      output_path: null,
      representation_slot: null,
      representation_slot_id: null,
      representation_slot_key: null,
      idempotency_key: id,
      ...over,
    })
    .execute();
}

async function hold(resourceRef: string): Promise<void> {
  const at = new Date(NOW).toISOString();
  await db
    .insertInto("acquisition_delays")
    .values({
      id: randomUUID(),
      resource_ref: resourceRef,
      book_target_id: null,
      slot_id: null,
      slot_key: null,
      representation_tag: null,
      profile_id: "profile",
      policy_fingerprint: "fp",
      state: "pending",
      next_at: at,
      lease_until: null,
      generation: 0,
      attempts: 0,
      reason: "delay window",
      correlation_id: randomUUID(),
      created_at: at,
      updated_at: at,
    })
    .execute();
}

const read = (adult = false) => readPipelineStations(db, { adult }, NOW);
const byId = (data: Awaited<ReturnType<typeof read>>) =>
  Object.fromEntries(data.stations.map((entry) => [entry.id, entry]));

describe("pipeline stations", () => {
  it("says it is still counting instead of showing a zero, then matches the Missing list", async () => {
    const movies = new MovieRepository(db);
    for (const title of ["Alpha", "Beta", "Gamma"]) await movies.create({ title, year: 2020 });
    const first = await read();
    expect(byId(first).wanted).toMatchObject({ count: null, unknown: "counting" });
    await settleWantedTotal(db);
    const second = await read();
    const list = await listWanted(db, { state: "missing", limit: 100 }, new Date(NOW));
    expect(byId(second).wanted).toMatchObject({
      count: list.items.length,
      capped: false,
      unknown: null,
      measuredAt: new Date(NOW).toISOString(),
    });
    expect(Object.values(second.wantedByDomain).reduce((sum, n) => sum + n, 0)).toBe(
      list.items.length
    );
    expect(list.items.length).toBeGreaterThan(0);
  });

  it("walks past the first page and admits when it stopped early", async () => {
    const movies = new MovieRepository(db);
    for (let i = 0; i < 130; i++) await movies.create({ title: `Film ${i}`, year: 2020 });
    const full = await countWanted(db, new Date(NOW));
    expect(full).toMatchObject({ total: 130, capped: false, byDomain: { movie: 130 } });
    expect(await countWanted(db, new Date(NOW), 1)).toMatchObject({ total: 100, capped: true });
  });

  it("keeps a transfer in one station only and flags what needs a look", async () => {
    await grab({ status: "downloading" });
    await grab({ status: "downloading", stall_strikes: 2 });
    await grab({ status: "dispatch_unknown" });
    await grab({ status: "completed", completed_at: new Date(NOW - 1_000).toISOString() });
    await grab({
      status: "completed",
      completed_at: new Date(NOW - IMPORT_OVERDUE_MS - 1_000).toISOString(),
    });
    await grab({ status: "imported", completed_at: new Date(NOW - 86_400_000).toISOString() });
    await grab({ status: "imported", completed_at: new Date(NOW - 9 * 86_400_000).toISOString() });
    await grab({ status: "failed" });
    const data = await read();
    expect(byId(data).download).toMatchObject({ count: 3, attention: 2, running: true });
    expect(byId(data).import).toMatchObject({ count: 2, attention: 1, running: false });
    expect(data.importedLastWeek).toBe(1);
  });

  it("does not call a fully stalled queue running", async () => {
    await grab({ status: "downloading", stall_strikes: 1 });
    expect(byId(await read()).download).toMatchObject({ count: 1, attention: 1, running: false });
  });

  it("counts the waiting choices the holds list shows, without adult rows for others", async () => {
    await hold("movie:m1");
    await hold("adult-scene:secret");
    await grab({ resource_ref: "adult-scene:secret" });
    const shared = byId(await read(false));
    expect(shared.choice!.count).toBe((await listHeldAcquisitions(db, { adult: false })).length);
    expect(shared.choice!.count).toBe(1);
    expect(shared.download).toMatchObject({ count: 0, running: false });
    const full = byId(await read(true));
    expect(full.choice!.count).toBe(2);
    expect(full.download!.count).toBe(1);
  });

  it("names why a subtitle count is missing", async () => {
    expect(byId(await read()).subtitles).toMatchObject({ count: null, unknown: "no_profile" });
    const at = new Date(NOW).toISOString();
    await db
      .insertInto("language_profiles")
      .values({
        id: "p",
        name: "Nederlands",
        requirements: "[]",
        audio_exclusions: "[]",
        equivalences: "[]",
        created_at: at,
      })
      .execute();
    expect(byId(await read()).subtitles).toMatchObject({ count: null, unknown: "no_sweep" });
    await db
      .insertInto("app_settings")
      .values({
        key: "subtitles.lastSweep",
        value: JSON.stringify({ sweptAt: at, wantedTotal: 12 }),
        updated_at: at,
      })
      .execute();
    const data = await read();
    expect(byId(data).subtitles).toMatchObject({ count: 12, unknown: null, measuredAt: at });
    expect(pipelineStationsResponseSchema.parse(data)).toEqual(data);
  });

  it("gives every active grab exactly one station, so the chain agrees with the Downloads page", async () => {
    for (const status of ACTIVE_GRAB_STATUSES) await grab({ status });
    const data = byId(await read());
    expect((data.download?.count ?? 0) + (data.import?.count ?? 0)).toBe(ACTIVE_GRAB_STATUSES.length);
    expect(data.download?.attention).toBe(2);
  });
});
