import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { SeriesRepository } from "@mediarr/domain";
import { endAcquisitionHold, heldAcquisitionsFor, holdKind, listHeldAcquisitions } from "./services/acquisitionHolds.js";

let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

async function hold(resourceRef: string, reason: string, state: "pending" | "completed" = "pending") {
  const id = randomUUID();
  const now = nowIso();
  await ctx.handle.db
    .insertInto("acquisition_delays")
    .values({
      id,
      resource_ref: resourceRef,
      book_target_id: null,
      slot_id: null,
      slot_key: null,
      representation_tag: null,
      profile_id: "profile",
      policy_fingerprint: "fp",
      state,
      next_at: new Date(Date.now() + 47 * 60_000).toISOString(),
      lease_until: null,
      generation: 0,
      attempts: 0,
      reason,
      correlation_id: randomUUID(),
      created_at: now,
      updated_at: now,
    })
    .execute();
  return id;
}

it("ST041: a series page sees its own episode and season holds, labelled, and nothing else", async () => {
  const series = new SeriesRepository(ctx.handle.db);
  const id = await series.create({ title: "Show" });
  const other = await series.create({ title: "Other" });
  await series.addSeason(id, 2);
  const episode = await series.addEpisode(id, { seasonNumber: 2, episodeNumber: 3 });
  const otherEpisode = await series.addEpisode(other, { seasonNumber: 1, episodeNumber: 1 });
  const e = await hold(`episode:${episode}`, "delay window active");
  const s = await hold(`season:${id}:2`, "indexer budget pacing");
  await hold(`episode:${otherEpisode}`, "delay window active");
  await hold(`episode:${episode}`, "delay window active", "completed");
  const holds = await heldAcquisitionsFor(ctx.handle.db, { seriesId: id });
  expect(holds.map((item) => [item.id, item.label, item.kind, item.canGrabNow]).sort()).toEqual(
    [
      [e, "Show S02E03", "delay", true],
      [s, "Show S02", "budget", false],
    ].sort()
  );
  expect(await listHeldAcquisitions(ctx.handle.db, { adult: false })).toHaveLength(3);
  expect(await endAcquisitionHold(ctx.handle.db, s, "admin")).toEqual({ ended: false, reason: "not_a_delay" });
});

it("ST041: audiobook delays and private adult holds are not offered", async () => {
  const audio = await hold("audiobook-edition:abc", "delay window active");
  expect(await endAcquisitionHold(ctx.handle.db, audio, "admin")).toEqual({ ended: false, reason: "unsupported_target" });
  await hold("adult-scene:abc", "delay window active");
  const visible = await listHeldAcquisitions(ctx.handle.db, { adult: false });
  expect(visible.map((item) => item.resourceRef)).toEqual(["audiobook-edition:abc"]);
  expect(visible[0]!.canGrabNow).toBe(false);
  expect(holdKind("delay hold ended by operator; grab runs on the next sweep")).toBe("delay");
  expect(holdKind("fresh search found no dispatchable candidate")).toBe("retry");
});
