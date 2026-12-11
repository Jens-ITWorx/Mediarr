import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { latestImportListOutcomes } from "./services/importListOutcomes.js";

/** ST061 — each list's latest recorded run, read from its `lists.synced` event. */
let ctx: TestDbContext;

beforeAll(async () => {
  ctx = await createSqliteTestDb();
}, 120_000);
afterAll(async () => ctx.cleanup());

const synced = (occurredAt: string, payload: unknown) =>
  ctx.handle.db
    .insertInto("events")
    .values({
      id: randomUUID(),
      type: "lists.synced",
      occurred_at: occurredAt,
      correlation_id: null,
      resource_ref: null,
      job_id: null,
      payload: typeof payload === "string" ? payload : JSON.stringify(payload),
    })
    .execute();

const materialized = (added: number, existing: number, skipped: number) => ({
  added,
  monitored: added,
  existing,
  skipped,
});

it("returns the latest run per list and ignores other lists and event types", async () => {
  await synced("2026-11-08T10:00:00.000Z", { sourceId: "a", added: 9, materialized: materialized(9, 1, 0) });
  await synced("2026-11-09T10:00:00.000Z", { sourceId: "a", added: 3, materialized: materialized(3, 40, 2) });
  await synced("2026-11-09T09:00:00.000Z", { sourceId: "other", materialized: materialized(1, 1, 1) });
  await ctx.handle.db
    .insertInto("events")
    .values({
      id: randomUUID(),
      type: "lists.something-else",
      occurred_at: "2026-11-09T11:00:00.000Z",
      correlation_id: null,
      resource_ref: null,
      job_id: null,
      payload: JSON.stringify({ sourceId: "a", materialized: materialized(100, 0, 0) }),
    })
    .execute();

  const outcomes = await latestImportListOutcomes(ctx.handle.db, ["a", "never-ran"]);
  expect(outcomes.get("a")).toEqual({ at: "2026-11-09T10:00:00.000Z", added: 3, existing: 40, skipped: 2 });
  // a list without a recorded run has no outcome rather than a made-up zero
  expect(outcomes.has("never-ran")).toBe(false);
  expect(outcomes.has("other")).toBe(false);
});

it("does not fall back to an older run when the latest record is malformed", async () => {
  await synced("2026-11-07T10:00:00.000Z", { sourceId: "b", materialized: materialized(5, 5, 5) });
  await synced("2026-11-09T12:00:00.000Z", { sourceId: "b", materialized: { added: -1, existing: 2, skipped: 0 } });
  await synced("2026-11-09T12:30:00.000Z", "{not json");
  const outcomes = await latestImportListOutcomes(ctx.handle.db, ["b"]);
  expect(outcomes.has("b")).toBe(false);
});

it("asks nothing of the database for no lists", async () => {
  expect((await latestImportListOutcomes(ctx.handle.db, [])).size).toBe(0);
});
