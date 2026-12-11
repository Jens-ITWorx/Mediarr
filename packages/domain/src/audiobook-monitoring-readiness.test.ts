import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "./books.js";
import { hasLegacyPendingAudiobookImport } from "./book-import-readiness.js";

type Owner = Parameters<typeof hasLegacyPendingAudiobookImport>[1];
let ctx: TestDbContext, db: Db;
let authorId: string, workId: string, editionId: string;

// SQL-only readiness markers, not physical placement, accepted receipts or recovery authority.
const material = () => ({
  version: 1,
  bindingVersion: 2,
  binding: "SQL-only material binding marker",
  parts: [{}],
  targets: [{}],
});
const legacy = () =>
  JSON.stringify({
    version: 1,
    binding: "SQL-only legacy binding marker",
    parts: [{}],
    targets: [{}],
  });

async function addEdition(targetWork: string): Promise<string> {
  const id = randomUUID(),
    now = nowIso();
  await db
    .insertInto("media_identities")
    .values({
      id,
      kind: "audiobook-edition",
      created_at: now,
      updated_at: now,
    })
    .execute();
  await db
    .insertInto("audiobook_editions")
    .values({
      identity_id: id,
      work_identity_id: targetWork,
      monitored: 1,
      manual_locks: "[]",
      created_at: now,
      updated_at: now,
    })
    .execute();
  return id;
}

async function addIntent(
  options: {
    edition?: string;
    planId?: string;
    payload?: string;
    status?: "pending" | "completed";
  } = {}
): Promise<string> {
  const planId = options.planId ?? randomUUID(),
    now = nowIso();
  const status = options.status ?? "pending";
  await db
    .insertInto("import_plans")
    .values({
      id: planId,
      status: "completed",
      plan: "{}",
      correlation_id: randomUUID(),
      created_at: now,
      updated_at: now,
      completed_at: now,
      error: null,
      op_count: 0,
    })
    .execute();
  await db
    .insertInto("audiobook_import_fulfillments")
    .values({
      plan_id: planId,
      edition_identity_id: options.edition ?? editionId,
      payload: options.payload ?? JSON.stringify(material()),
      status,
      representation_id: null,
      created_at: now,
      completed_at: status === "completed" ? now : null,
    })
    .execute();
  return planId;
}

const owners = (): Owner[] => [
  { kind: "edition", identityId: editionId },
  { kind: "work", identityId: workId },
  { kind: "author", identityId: authorId },
];
const snapshot = async () => ({
  plans: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
  intents: await db
    .selectFrom("audiobook_import_fulfillments")
    .selectAll()
    .orderBy("plan_id")
    .execute(),
  editions: await db.selectFrom("audiobook_editions").selectAll().orderBy("identity_id").execute(),
  works: await db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
  authors: await db.selectFrom("authors").selectAll().orderBy("identity_id").execute(),
});
async function expectReadiness(expected: boolean, scopes = owners(), connection = db) {
  const before = await snapshot();
  for (const scope of scopes) {
    expect(await hasLegacyPendingAudiobookImport(connection, scope), scope.kind).toBe(expected);
  }
  expect(await snapshot()).toEqual(before);
}

function resultObserver() {
  const pages: Record<string, unknown>[][] = [];
  const connection = db.withPlugin({
    transformQuery: ({ node }) => node,
    async transformResult({ result }) {
      expect(result.rows.length).toBeLessThanOrEqual(1);
      for (const row of result.rows) expect(Object.keys(row).sort()).toEqual(["id", "payload"]);
      pages.push(result.rows);
      return result;
    },
  });
  return { connection, pages };
}

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  db = ctx.handle.db;
  const books = new BookRepository(db);
  authorId = await books.createAuthor({ name: "Readiness Author" });
  workId = await books.addWork(authorId, { title: "Readiness Work" });
  editionId = await addEdition(workId);
});
afterEach(async () => {
  await ctx.cleanup();
});

describe("Audiobook monitoring readiness (SQLite SQL-only)", () => {
  it("allows all owner scopes when there are no pending imports", async () => {
    await expectReadiness(false);
  });

  it("ignores unrelated pending legacy imports for all three owner scopes", async () => {
    const books = new BookRepository(db);
    const unrelatedWork = await books.addWork(
      await books.createAuthor({ name: "Unrelated Author" }),
      { title: "Unrelated Work" }
    );
    await addIntent({ edition: await addEdition(unrelatedWork), payload: legacy() });
    await expectReadiness(false);
  });

  it("ignores completed legacy and malformed imports", async () => {
    await addIntent({ payload: legacy(), status: "completed" });
    await addIntent({ payload: "invalid legacy JSON", status: "completed" });
    await expectReadiness(false);
  });

  it("holds pending legacy imports for Edition, Work and Author", async () => {
    await addIntent({ payload: legacy() });
    await expectReadiness(true);
  });

  it("includes sibling Editions for Work and Author but not the selected Edition", async () => {
    await addIntent({ edition: await addEdition(workId), payload: legacy() });
    await expectReadiness(false, [owners()[0]!]);
    await expectReadiness(true, owners().slice(1));
  });

  it("includes another Work of the same Author only in Author scope", async () => {
    const otherWork = await new BookRepository(db).addWork(authorId, { title: "Sibling Work" });
    await addIntent({ edition: await addEdition(otherWork), payload: legacy() });
    await expectReadiness(false, owners().slice(0, 2));
    await expectReadiness(true, [owners()[2]!]);
  });

  it("recognizes the settled material profile without claiming receipt validity", async () => {
    await addIntent();
    await expectReadiness(false);
  });

  const invalidProfiles = [
    { label: "invalid JSON", payload: "{" },
    { label: "null", payload: "null" },
    { label: "array", payload: "[]" },
    { label: "scalar", payload: "42" },
    { label: "unknown payload version", payload: JSON.stringify({ ...material(), version: 2 }) },
    {
      label: "missing payload version",
      payload: JSON.stringify({ ...material(), version: undefined }),
    },
    {
      label: "unknown binding version",
      payload: JSON.stringify({ ...material(), bindingVersion: 3 }),
    },
    {
      label: "string binding version",
      payload: JSON.stringify({ ...material(), bindingVersion: "2" }),
    },
    {
      label: "null binding version",
      payload: JSON.stringify({ ...material(), bindingVersion: null }),
    },
    { label: "missing binding", payload: JSON.stringify({ ...material(), binding: undefined }) },
    { label: "empty binding", payload: JSON.stringify({ ...material(), binding: "" }) },
    { label: "blank binding", payload: JSON.stringify({ ...material(), binding: " \t\n" }) },
    { label: "nonstring binding", payload: JSON.stringify({ ...material(), binding: {} }) },
    { label: "missing parts", payload: JSON.stringify({ ...material(), parts: undefined }) },
    { label: "empty parts", payload: JSON.stringify({ ...material(), parts: [] }) },
    { label: "nonarray parts", payload: JSON.stringify({ ...material(), parts: {} }) },
    { label: "missing targets", payload: JSON.stringify({ ...material(), targets: undefined }) },
    { label: "empty targets", payload: JSON.stringify({ ...material(), targets: [] }) },
    { label: "nonarray targets", payload: JSON.stringify({ ...material(), targets: "target" }) },
  ];
  it.each(invalidProfiles)(
    "holds $label without mutating retained evidence",
    async ({ payload }) => {
      await addIntent({ payload });
      await expectReadiness(true);
    }
  );

  it("finds a legacy row after material rows using one-row ordered keyset pages", async () => {
    const ids = ["page-0001", "page-0002", "page-0003", "page-0004"];
    for (const planId of [...ids].reverse()) await addIntent({ planId });
    const legacyId = "page-0005";
    await addIntent({ planId: legacyId, payload: legacy() });
    const { connection, pages } = resultObserver();
    await expectReadiness(true, [owners()[0]!], connection);
    expect(pages.map((rows) => rows[0]?.id)).toEqual([...ids, legacyId]);
  });

  it.each([32, 33])(
    "bounds %i recognized material pending rows for every owner scope",
    async (count) => {
      for (let i = 0; i < count; i++) {
        await addIntent({ planId: `material-${String(i).padStart(4, "0")}` });
      }
      await expectReadiness(count > 32);
      const { connection, pages } = resultObserver();
      await expectReadiness(count > 32, [owners()[0]!], connection);
      expect(pages).toHaveLength(33);
      expect(pages.flat()).toHaveLength(count);
    }
  );

  const sizedPayload = (bytes: number) => {
    const empty = JSON.stringify({ ...material(), padding: "" });
    return JSON.stringify({ ...material(), padding: "x".repeat(bytes - Buffer.byteLength(empty)) });
  };
  it("allows a recognized payload exactly at the byte limit", async () => {
    const payload = sizedPayload(262_144);
    expect(Buffer.byteLength(payload)).toBe(262_144);
    await addIntent({ payload });
    await expectReadiness(false);
  });

  it.each([
    { label: "ASCII", payload: sizedPayload(262_145) },
    {
      label: "UTF-8",
      payload: JSON.stringify({ ...material(), padding: "\u00e9".repeat(140_000) }),
    },
  ])("holds oversized $label payloads before raw bytes hydrate", async ({ payload }) => {
    expect(Buffer.byteLength(payload)).toBeGreaterThan(262_144);
    await addIntent({ payload });
    await expectReadiness(true);
    const { connection, pages } = resultObserver();
    await expectReadiness(true, owners(), connection);
    expect(pages).toHaveLength(3);
    for (const row of pages.flat()) {
      expect(typeof row.id).toBe("string");
      expect(row.payload).toBeNull();
    }
    expect(Buffer.byteLength(JSON.stringify(pages))).toBeLessThan(1024);
  });

  it("allows a plan ID exactly at the byte limit", async () => {
    await addIntent({ planId: "x".repeat(256) });
    await expectReadiness(false);
  });

  it.each([
    { label: "ASCII", planId: "x".repeat(257) },
    { label: "UTF-8", planId: "\u00e9".repeat(129) },
  ])("holds oversized $label plan IDs before raw IDs hydrate", async ({ planId }) => {
    expect(Buffer.byteLength(planId)).toBeGreaterThan(256);
    await addIntent({ planId });
    await expectReadiness(true);
    const { connection, pages } = resultObserver();
    await expectReadiness(true, owners(), connection);
    expect(pages).toHaveLength(3);
    for (const row of pages.flat()) expect(row.id).toBeNull();
    expect(JSON.stringify(pages)).not.toContain(planId);
  });
});
