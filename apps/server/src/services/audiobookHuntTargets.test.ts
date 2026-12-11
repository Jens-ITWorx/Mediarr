import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso, sql, type Db, type GrabsTable } from "@mediarr/database";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { listAudiobookHuntTargets } from "./audiobookHuntTargets.js";

let ctx: Awaited<ReturnType<typeof createSqliteTestDb>>;
let db: Db;
let authorId: string;
let workId: string;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  db = ctx.handle.db;
  const repo = new AudiobookRepository(db);
  authorId = await repo.findOrCreateAuthor({ name: "Hunt Author" });
  workId = await repo.findOrCreateWork(authorId, { title: "Hunt Work" });
});

afterEach(async () => ctx.cleanup());

async function addEdition(options: { title?: string; monitored?: boolean } = {}) {
  const repo = new AudiobookRepository(db);
  const work = options.title
    ? await repo.findOrCreateWork(authorId, { title: options.title })
    : workId;
  const id = await repo.createEdition({ workIdentityId: work });
  if (options.monitored === false)
    await db
      .updateTable("audiobook_editions")
      .set({ monitored: 0 })
      .where("identity_id", "=", id)
      .execute();
  return { id, work };
}

async function addGrab(editionId: string, status: GrabsTable["status"]) {
  await db
    .insertInto("grabs")
    .values({
      id: randomUUID(),
      release_title: "Synthetic Audio grab",
      resource_ref: `audiobook-edition:${editionId}`,
      status,
      grabbed_at: nowIso(),
      correlation_id: randomUUID(),
    })
    .execute();
}

async function addJob(editionId: string, type: string, status: string) {
  await sql`insert into jobs (id, type, payload, status, priority, attempt, max_attempts,
    backoff_base_ms, run_at, queued_at, cancel_requested, correlation_id)
    values (${randomUUID()}, ${type}, ${JSON.stringify({ editionId })}, ${status}, 0, 0, 3,
      1000, ${nowIso()}, ${nowIso()}, 0, ${randomUUID()})`.execute(db);
}

async function addFulfillment(editionId: string) {
  const planId = randomUUID();
  const now = nowIso();
  await db
    .insertInto("import_plans")
    .values({
      id: planId,
      status: "planned",
      plan: JSON.stringify({ id: planId, files: [], collisions: [] }),
      correlation_id: randomUUID(),
      created_at: now,
      updated_at: now,
      completed_at: null,
      error: null,
      op_count: 0,
    })
    .execute();
  await db
    .insertInto("audiobook_import_fulfillments")
    .values({
      plan_id: planId,
      edition_identity_id: editionId,
      payload: "{}",
      status: "pending",
      representation_id: null,
      created_at: now,
      completed_at: null,
    })
    .execute();
}

async function addRepresentation(editionId: string) {
  await new AudiobookRepository(db).createRepresentation({
    editionIdentityId: editionId,
    kind: "single-file",
    source: "acquired",
    isDefault: false,
  });
}

async function addGlobalExclusion() {
  await db
    .insertInto("acquisition_exclusions")
    .values({
      id: randomUUID(),
      scope_type: "global",
      domain: null,
      resource_ref: null,
      title: "Synthetic global block",
      reason: "fixture",
      detail: null,
      created_at: nowIso(),
      created_by: null,
      cleared_at: null,
      cleared_by: null,
    })
    .execute();
}

describe("Audio Hunt target reader", () => {
  it("does not expose an Edition whose prior dispatch requires reconciliation", async () => {
    const edition = await addEdition();
    await addGrab(edition.id, "reconciliation_required");
    expect((await listAudiobookHuntTargets(db, null, 20)).targets).toEqual([]);
  });
  it("returns only canonical, fully monitored Editions with stable Audio cursors", async () => {
    const valid = await addEdition();
    const unmonitoredEdition = await addEdition({ monitored: false });
    const unmonitoredWork = await addEdition({ title: "Unmonitored Work" });
    await db
      .updateTable("works")
      .set({ monitored: 0 })
      .where("identity_id", "=", unmonitoredWork.work)
      .execute();
    const repo = new AudiobookRepository(db);
    const unmonitoredAuthorId = await repo.findOrCreateAuthor({ name: "Unmonitored Hunt Author" });
    const unmonitoredAuthorWork = await repo.findOrCreateWork(unmonitoredAuthorId, {
      title: "Unmonitored Author Work",
    });
    const unmonitoredAuthorEdition = await repo.createEdition({
      workIdentityId: unmonitoredAuthorWork,
    });
    await db
      .updateTable("authors")
      .set({ monitored: 0 })
      .where("identity_id", "=", unmonitoredAuthorId)
      .execute();
    const wrongEditionKind = await addEdition({ title: "Wrong Edition Kind" });
    await db
      .updateTable("media_identities")
      .set({ kind: "work" })
      .where("id", "=", wrongEditionKind.id)
      .execute();
    const wrongWorkKind = await addEdition({ title: "Wrong Work Kind" });
    await db
      .updateTable("media_identities")
      .set({ kind: "author" })
      .where("id", "=", wrongWorkKind.work)
      .execute();

    const result = await listAudiobookHuntTargets(db, null, 20);

    expect(result).toEqual({
      targets: [
        {
          resourceRef: `audiobook-edition:${valid.id}`,
          cursorKey: `a:${valid.id}`,
          representationSlot: null,
        },
      ],
      nextCursor: valid.id,
      complete: true,
    });
    expect(result.targets.map((target) => target.resourceRef)).not.toContain(
      `audiobook-edition:${unmonitoredEdition.id}`
    );
    expect(result.targets.map((target) => target.resourceRef)).not.toContain(
      `audiobook-edition:${unmonitoredWork.id}`
    );
    expect(result.targets.map((target) => target.resourceRef)).not.toContain(
      `audiobook-edition:${unmonitoredAuthorEdition}`
    );
    expect(result.targets.map((target) => target.resourceRef)).not.toContain(
      `audiobook-edition:${wrongEditionKind.id}`
    );
    expect(result.targets.map((target) => target.resourceRef)).not.toContain(
      `audiobook-edition:${wrongWorkKind.id}`
    );
  });

  it("excludes every representation and any retained import fulfillment", async () => {
    const represented = await addEdition();
    await addRepresentation(represented.id);
    const fulfilled = await addEdition();
    await addFulfillment(fulfilled.id);
    const wanted = await addEdition();

    expect((await listAudiobookHuntTargets(db, null, 20)).targets).toEqual([
      {
        resourceRef: `audiobook-edition:${wanted.id}`,
        cursorKey: `a:${wanted.id}`,
        representationSlot: null,
      },
    ]);
  });

  it.each(["audiobooks.import", "audiobooks.m4b"] as const)(
    "excludes retained legacy %s jobs in every retained job state",
    async (type) => {
      for (const state of ["queued", "succeeded", "failed", "cancelled"])
        await addJob((await addEdition()).id, type, state);
      expect((await listAudiobookHuntTargets(db, null, 200)).targets).toEqual([]);
    }
  );

  it.each([
    "pending",
    "dispatching",
    "dispatch_unknown",
    "sent",
    "downloading",
    "completed",
  ] as const)("excludes an Edition with an active %s grab", async (status) => {
    const edition = await addEdition();
    await addGrab(edition.id, status);
    expect((await listAudiobookHuntTargets(db, null, 20)).targets).toEqual([]);
  });

  it("allows failed grabs and blocks active acquisition exclusions", async () => {
    const failed = await addEdition();
    await addGrab(failed.id, "failed");
    const blocked = await addEdition();
    await db
      .insertInto("acquisition_exclusions")
      .values({
        id: randomUUID(),
        scope_type: "item",
        domain: "audiobook",
        resource_ref: `audiobook-edition:${blocked.id}`,
        title: "Synthetic item block",
        reason: "fixture",
        detail: null,
        created_at: nowIso(),
        created_by: null,
        cleared_at: null,
        cleared_by: null,
      })
      .execute();
    const result = await listAudiobookHuntTargets(db, null, 20);
    expect(result.targets).toEqual([
      {
        resourceRef: `audiobook-edition:${failed.id}`,
        cursorKey: `a:${failed.id}`,
        representationSlot: null,
      },
    ]);
    expect(result.targets.map((target) => target.resourceRef)).not.toContain(
      `audiobook-edition:${blocked.id}`
    );
  });

  it("honors an active Audiobook domain exclusion", async () => {
    const edition = await addEdition();
    await db
      .insertInto("acquisition_exclusions")
      .values({
        id: randomUUID(),
        scope_type: "domain",
        domain: "audiobook",
        resource_ref: null,
        title: "Synthetic domain block",
        reason: "fixture",
        detail: null,
        created_at: nowIso(),
        created_by: null,
        cleared_at: null,
        cleared_by: null,
      })
      .execute();
    expect((await listAudiobookHuntTargets(db, null, 20)).targets).not.toContainEqual({
      resourceRef: `audiobook-edition:${edition.id}`,
      cursorKey: `a:${edition.id}`,
      representationSlot: null,
    });
  });

  it("returns Unicode-titled Editions without text normalization", async () => {
    const unicode = await addEdition({ title: "Ångström 世界" });
    const result = await listAudiobookHuntTargets(db, null, 20);
    expect(result.targets).toContainEqual({
      resourceRef: `audiobook-edition:${unicode.id}`,
      cursorKey: `a:${unicode.id}`,
      representationSlot: null,
    });
  });

  it("advances across blocked candidate pages and returns the next eligible Edition", async () => {
    const candidates = await addManyEditions(202);
    for (const edition of candidates.slice(0, 200)) await addRepresentation(edition.id);

    const result = await listAudiobookHuntTargets(db, null, 1);
    expect(result.targets).toEqual([
      {
        resourceRef: `audiobook-edition:${candidates[200]!.id}`,
        cursorKey: `a:${candidates[200]!.id}`,
        representationSlot: null,
      },
    ]);
    expect(result.nextCursor).toBe(candidates[200]!.id);
    expect(result.complete).toBe(false);

    const next = await listAudiobookHuntTargets(db, result.nextCursor, 1);
    expect(next.targets).toEqual([
      {
        resourceRef: `audiobook-edition:${candidates[201]!.id}`,
        cursorKey: `a:${candidates[201]!.id}`,
        representationSlot: null,
      },
    ]);
    expect(next.complete).toBe(true);
  });

  it("bounds blocked scans and advances the cursor past a zero-target page", async () => {
    const candidates = await addManyEditions(405);
    await addGlobalExclusion();

    const first = await listAudiobookHuntTargets(db, null, 20);
    expect(first.targets).toEqual([]);
    expect(first.nextCursor).toBe(candidates[399]!.id);
    expect(first.complete).toBe(false);

    const second = await listAudiobookHuntTargets(db, first.nextCursor, 20);
    expect(second.targets).toEqual([]);
    expect(second.nextCursor).toBe(candidates[404]!.id);
    expect(second.complete).toBe(true);
  });

  it.each([
    { after: "not-an-id", limit: 20 },
    { after: "00000000-0000-4000-8000-00000000000A", limit: 20 },
    { after: null, limit: 0 },
    { after: null, limit: 201 },
    { after: null, limit: 1.5 },
  ])("rejects invalid cursor or limit $after / $limit", async ({ after, limit }) => {
    await expect(listAudiobookHuntTargets(db, after, limit)).rejects.toThrow();
  });
});

async function addManyEditions(count: number) {
  const stamp = nowIso();
  const ids = Array.from(
    { length: count },
    (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`
  );
  for (let start = 0; start < ids.length; start += 50) {
    const batch = ids.slice(start, start + 50);
    await db
      .insertInto("media_identities")
      .values(
        batch.map((id) => ({
          id,
          kind: "audiobook-edition" as const,
          created_at: stamp,
          updated_at: stamp,
        }))
      )
      .execute();
    await db
      .insertInto("audiobook_editions")
      .values(
        batch.map((identity_id) => ({
          identity_id,
          work_identity_id: workId,
          subtitle: null,
          language: null,
          abridged: null,
          publisher: null,
          publication_date: null,
          isbn: null,
          total_duration_seconds: null,
          expected_part_count: null,
          quality_profile_id: null,
          monitored: 1,
          manual_locks: "[]",
          created_at: stamp,
          updated_at: stamp,
        }))
      )
      .execute();
  }
  return ids.map((id) => ({ id }));
}
