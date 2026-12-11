import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import type { Db } from "@mediarr/database";
import { duplicateGrabs } from "./services/duplicateGrabs.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function grab(db: Db, id: string, resourceRef: string, status: string, slot: string | null = null) {
  await db
    .insertInto("grabs")
    .values({
      id,
      release_title: `${id}.release`,
      resource_ref: resourceRef,
      indexer_id: null,
      download_client_id: null,
      external_client_job_id: null,
      status: status as never,
      grabbed_at: `2026-11-10T0${id.length % 9}:00:00.000Z`,
      completed_at: null,
      import_plan_id: null,
      correlation_id: `corr-${String(Math.random()).slice(2)}`,
      stall_strikes: 0,
      last_progress: null,
      last_progress_at: null,
      failure_reason: null,
      output_path: null,
      representation_slot: null,
      representation_slot_id: null,
      representation_slot_key: slot,
      idempotency_key: id,
    } as never)
    .execute();
}

describe("duplicate grabs (OP036)", () => {
  it("flags the same item and slot downloading twice, ignoring finished grabs, other slots and private items", async () => {
    const ctx = await createSqliteTestDb();
    cleanups.push(() => ctx.cleanup());
    const db = ctx.handle.db;
    await grab(db, "a", "movie:1", "downloading");
    await grab(db, "bb", "movie:1", "sent");
    await grab(db, "c", "movie:1", "imported"); // finished: not a duplicate
    await grab(db, "d", "movie:2", "downloading", "uhd");
    await grab(db, "e", "movie:2", "downloading", "hd"); // another slot: wanted, not a duplicate
    await grab(db, "f", "adult-scene:1", "downloading");
    await grab(db, "gg", "adult-scene:1", "downloading");
    const visible = await duplicateGrabs(db, { hidePrivate: true });
    expect(visible.groups).toHaveLength(1);
    expect(visible.groups[0]).toMatchObject({ resourceRef: "movie:1", slotKey: null });
    expect(visible.groups[0]!.grabs.map((g) => g.id).sort()).toEqual(["a", "bb"]);
    const all = await duplicateGrabs(db, { hidePrivate: false });
    expect(all.groups.map((g) => g.resourceRef)).toEqual(["adult-scene:1", "movie:1"]);
  });
});
