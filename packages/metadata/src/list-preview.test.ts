import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type ListSourcesTable } from "@mediarr/database";
import { ListSyncEngine } from "./lists.js";
import { ListPreviewService, TombstoneService } from "./list-preview.js";
import { AcquisitionExclusionRepository } from "@mediarr/domain";

/**
 * Import List preview + re-add protection (§8/§10).
 *
 * The two properties that matter: asking "what would this do?" must not DO anything, and a
 * deliberate removal must not be undone by the next sync — otherwise the operator's decision loses
 * to a remote feed, quietly, every interval, forever.
 */

let ctx: TestDbContext;
const preview = () => new ListPreviewService(ctx.handle.db);
const tombstones = () => new TombstoneService(ctx.handle.db);

beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

async function makeSource(domain = "movie"): Promise<ListSourcesTable> {
  const engine = new ListSyncEngine(ctx.handle.db);
  const id = await engine.createSource({ name: "Test list", kind: "url", domain });
  return ctx.handle.db
    .selectFrom("list_sources")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
}

async function addMovie(title: string, monitored = true): Promise<string> {
  const identityId = randomUUID();
  await ctx.handle.db
    .insertInto("media_identities")
    .values({ id: identityId, kind: "movie", created_at: nowIso(), updated_at: nowIso() })
    .execute();
  await ctx.handle.db
    .insertInto("movies")
    .values({
      identity_id: identityId,
      title,
      sort_title: title.toLowerCase(),
      year: 2020,
      status: "released",
      monitored: monitored ? 1 : 0,
      monitor_policy: null,
      representation_profile_id: null,
      added_at: nowIso(),
      updated_at: nowIso(),
    })
    .execute();
  return identityId;
}

const item = (title: string, year?: number) => ({
  externalKey: `key-${title}`,
  title,
  ...(year !== undefined ? { year } : {}),
});

describe("preview classifies every item and mutates nothing", () => {
  it("marks an unknown item WOULD_ADD", async () => {
    const source = await makeSource();
    const result = await preview().evaluate(source, [item("Arrival", 2016)]);
    expect(result.items[0]!.disposition).toBe("WOULD_ADD");
    expect(result.counts.WOULD_ADD).toBe(1);
    expect(result.readOnly).toBe(true);
  });

  it("PREVIEW DOES NOT MUTATE — no entity is created by asking", async () => {
    const source = await makeSource();
    await preview().evaluate(source, [item("Arrival", 2016), item("Dune", 2021)]);
    expect(await ctx.handle.db.selectFrom("movies").selectAll().execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("list_items").selectAll().execute()).toEqual([]);
  });

  it("marks an existing monitored entity ALREADY_EXISTS with its identity", async () => {
    const source = await makeSource();
    const id = await addMovie("Arrival");
    const result = await preview().evaluate(source, [item("arrival")]);
    expect(result.items[0]!.disposition).toBe("ALREADY_EXISTS");
    expect(result.items[0]!.identityId).toBe(id);
  });

  it("marks an existing UNMONITORED entity WOULD_MONITOR rather than adding a duplicate", async () => {
    const source = await makeSource();
    await addMovie("Arrival", false);
    const result = await preview().evaluate(source, [item("Arrival")]);
    expect(result.items[0]!.disposition).toBe("WOULD_MONITOR");
  });

  it("marks duplicate library titles AMBIGUOUS instead of attaching to the wrong one", async () => {
    const source = await makeSource();
    await addMovie("Arrival");
    await addMovie("Arrival");
    const result = await preview().evaluate(source, [item("Arrival")]);
    expect(result.items[0]!.disposition).toBe("AMBIGUOUS");
    expect(result.items[0]!.remediation).toMatch(/disambiguate/i);
  });

  it("reports an unsupported domain honestly rather than pretending", async () => {
    const source = await makeSource("podcast");
    const result = await preview().evaluate(source, [item("Some Show")]);
    expect(result.items[0]!.disposition).toBe("UNSUPPORTED");
  });
});

describe("filters reject with a reason", () => {
  it("rejects an item outside the year range", async () => {
    const source = await makeSource();
    const result = await preview().evaluate(source, [item("Old Film", 1970)], { minYear: 2000 });
    expect(result.items[0]!.disposition).toBe("POLICY_REJECTED");
    expect(result.items[0]!.reason).toMatch(/before the list's minimum/);
  });

  it("rejects an item whose title contains an excluded term", async () => {
    const source = await makeSource();
    const result = await preview().evaluate(source, [item("A Documentary", 2020)], {
      excludeTitleContains: "documentary",
    });
    expect(result.items[0]!.disposition).toBe("POLICY_REJECTED");
  });

  it("keeps an item that satisfies the filters", async () => {
    const source = await makeSource();
    const result = await preview().evaluate(source, [item("Arrival", 2016)], {
      minYear: 2000,
      maxYear: 2020,
    });
    expect(result.items[0]!.disposition).toBe("WOULD_ADD");
  });
});

describe("exclusions", () => {
  it("marks a list-scoped exclusion EXCLUDED and says which scope", async () => {
    const source = await makeSource();
    await ctx.handle.db
      .insertInto("list_exclusions")
      .values({
        id: randomUUID(),
        source_id: source.id,
        external_key: null,
        title: "Arrival",
        year: null,
        reason: "not wanted from this list",
        created_at: nowIso(),
        created_by: null,
      })
      .execute();
    const result = await preview().evaluate(source, [item("Arrival")]);
    expect(result.items[0]!.disposition).toBe("EXCLUDED");
    expect(result.items[0]!.reason).toMatch(/from this list/);
  });

  it("applies a GLOBAL exclusion to every list", async () => {
    const source = await makeSource();
    await ctx.handle.db
      .insertInto("list_exclusions")
      .values({
        id: randomUUID(),
        source_id: null,
        external_key: null,
        title: "Arrival",
        year: null,
        reason: "never want this",
        created_at: nowIso(),
        created_by: null,
      })
      .execute();
    const result = await preview().evaluate(source, [item("Arrival")]);
    expect(result.items[0]!.reason).toMatch(/everywhere/);
  });

  it("applies generic domain and item fences before list materialization", async () => {
    const source = await makeSource();
    const id = await addMovie("Already fenced");
    const repo = new AcquisitionExclusionRepository(ctx.handle.db);
    await repo.record({
      scopeType: "domain",
      domain: "movie",
      title: "Movies",
      reason: "pause all movie intake",
    });
    let result = await preview().evaluate(source, [item("A new movie")]);
    expect(result.items[0]!.disposition).toBe("EXCLUDED");
    expect(result.items[0]!.reason).toMatch(/pause all movie intake/);

    await ctx.handle.db
      .updateTable("acquisition_exclusions")
      .set({ cleared_at: nowIso() })
      .where("domain", "=", "movie")
      .execute();
    await repo.record({
      scopeType: "item",
      resourceRef: `movie:${id}`,
      title: "Already fenced",
      reason: "do not reacquire this item",
    });
    result = await preview().evaluate(source, [item("Already fenced")]);
    expect(result.items[0]!.disposition).toBe("EXCLUDED");
    expect(result.items[0]!.identityId).toBe(id);
  });
});

describe("re-add protection — a deliberate removal outranks the feed (§10)", () => {
  it("marks a manually deleted title TOMBSTONED rather than re-adding it", async () => {
    const source = await makeSource();
    await tombstones().record({ title: "Arrival", reason: "manually_deleted" });
    const result = await preview().evaluate(source, [item("Arrival")]);
    expect(result.items[0]!.disposition).toBe("TOMBSTONED");
    expect(result.items[0]!.reason).toMatch(/must not undo that/);
    expect(result.items[0]!.remediation).toMatch(/clear the tombstone/i);
  });

  it("blocks a retired representation too", async () => {
    const source = await makeSource();
    await tombstones().record({ title: "Retired", reason: "representation_retired" });
    const result = await preview().evaluate(source, [item("Retired")]);
    expect(result.items[0]!.disposition).toBe("TOMBSTONED");
  });

  it("does NOT block when the reason was not deliberate", async () => {
    const source = await makeSource();
    // storage being offline means we cannot SEE it, not that the operator wanted it gone —
    // blocking forever on that would be wrong for an entirely different reason
    await tombstones().record({ title: "Offline", reason: "storage_offline" });
    const result = await preview().evaluate(source, [item("Offline")]);
    expect(result.items[0]!.disposition).toBe("WOULD_ADD");
  });

  it("does not block after the tombstone is cleared", async () => {
    const source = await makeSource();
    const id = await tombstones().record({ title: "Arrival", reason: "manually_deleted" });
    expect((await preview().evaluate(source, [item("Arrival")])).items[0]!.disposition).toBe(
      "TOMBSTONED"
    );
    await tombstones().clear(id);
    expect((await preview().evaluate(source, [item("Arrival")])).items[0]!.disposition).toBe(
      "WOULD_ADD"
    );
  });

  it("lists active tombstones with whether each blocks a re-add", async () => {
    await tombstones().record({ title: "Deliberate", reason: "manually_deleted" });
    await tombstones().record({ title: "Incidental", reason: "storage_offline" });
    const rows = await tombstones().list();
    expect(rows.find((r) => r.title === "Deliberate")!.blocksReacquire).toBe(true);
    expect(rows.find((r) => r.title === "Incidental")!.blocksReacquire).toBe(false);
  });
});

describe("scheduling and health", () => {
  it("makes a new source due immediately, then schedules by its interval", async () => {
    const engine = new ListSyncEngine(ctx.handle.db);
    const id = await engine.createSource({
      name: "Hourly",
      kind: "url",
      domain: "movie",
      intervalMinutes: 60,
    });
    expect(await engine.dueSources()).toContain(id);

    await engine.recordRun(id, { items: 12 });
    // after a run it is not due again until the interval elapses
    expect(await engine.dueSources()).not.toContain(id);
    expect(await engine.dueSources(new Date(Date.now() + 61 * 60_000))).toContain(id);
  });

  it("records health and the error so a failing list is visible rather than silently dead", async () => {
    const engine = new ListSyncEngine(ctx.handle.db);
    const id = await engine.createSource({ name: "Broken", kind: "url", domain: "movie" });
    await engine.recordRun(id, { items: 0, error: "connection refused" });
    const row = await ctx.handle.db
      .selectFrom("list_sources")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.health).toBe("failing");
    expect(row.last_error).toBe("connection refused");
  });

  it("never returns a disabled source as due", async () => {
    const engine = new ListSyncEngine(ctx.handle.db);
    const id = await engine.createSource({
      name: "Off",
      kind: "url",
      domain: "movie",
      enabled: false,
    });
    expect(await engine.dueSources()).not.toContain(id);
  });
});
