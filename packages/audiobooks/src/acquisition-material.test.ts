import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sql, type Db } from "@mediarr/database";
import { createSqliteTestDb, createPostgresTestDb } from "@mediarr/database/testing";
import { AudiobookRepository } from "./repository.js";
import { audiobookImportBinding } from "./fulfillment.js";
import * as identity from "./edition-identity-metadata.js";
import {
  AudiobookAcquisitionMaterialError,
  readAudiobookAcquisitionMaterial,
} from "./acquisition-material.js";

let ctx: Awaited<ReturnType<typeof createSqliteTestDb>>, db: Db;
let editionId: string, workId: string, authorId: string, profileId: string;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  db = ctx.handle.db;
  const repo = new AudiobookRepository(db);
  authorId = await repo.findOrCreateAuthor({ name: "Material author" });
  workId = await repo.findOrCreateWork(authorId, { title: "Material work" });
  editionId = await repo.createEdition({ workIdentityId: workId, narrators: ["Zulu", "Alpha"] });
  profileId = randomUUID();
  await db
    .insertInto("quality_profiles")
    .values({
      id: profileId,
      name: "Material profile",
      items: "[]",
      quality_groups: null,
      cutoff: "WEBDL-1080p",
      upgrades_allowed: 1,
      min_format_score: 0,
      cutoff_format_score: null,
      format_scores: "{}",
      size_limits: "{}",
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
    })
    .execute();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.cleanup();
});
const hash = (raw: string) => createHash("sha256").update(raw).digest("hex");
const legacyHash = () => audiobookImportBinding(db, editionId, 2).then(hash);

it("matches exact legacy V2 bytes for nullable metadata and stored narrator order", async () => {
  const expected = await legacyHash();
  expect(await readAudiobookAcquisitionMaterial(db, editionId)).toEqual({
    editionId,
    workId,
    authorId,
    qualityProfileId: null,
    monitored: true,
    materialBindingSha256: expected,
  });
});
it("matches Unicode identity and every populated raw V2 column without normalization", async () => {
  await db
    .updateTable("audiobook_editions")
    .set({
      subtitle: "Sous-titre \u00e9",
      language: "fr",
      abridged: 1,
      publisher: "\u51fa\u7248",
      publication_date: "2024-02-03",
      isbn: "9781234567890",
      total_duration_seconds: 901.5,
      expected_part_count: 2,
      quality_profile_id: profileId,
      manual_locks: '[ "language", "narrators" ]',
    })
    .where("identity_id", "=", editionId)
    .execute();
  await db
    .updateTable("works")
    .set({
      title: "\u00c9tude",
      series_name: "\u7cfb\u5217",
      series_position: 1.25,
      first_published_year: 2024,
    })
    .where("identity_id", "=", workId)
    .execute();
  await db
    .updateTable("authors")
    .set({ name: "Zo\u00eb", sort_name: "zo\u00eb" })
    .where("identity_id", "=", authorId)
    .execute();
  await new AudiobookRepository(db).setNarrators(editionId, ["\u00c9lodie", "\u674e"]);
  expect((await readAudiobookAcquisitionMaterial(db, editionId)).materialBindingSha256).toBe(
    await legacyHash()
  );
});
it("accepts exact UTF-8 text, lock, date, ISBN and aggregate narrator byte boundaries", async () => {
  await db
    .updateTable("audiobook_editions")
    .set({
      subtitle: "\u00e9".repeat(4096),
      publisher: "p".repeat(8192),
      language: "l".repeat(8192),
      publication_date: "d".repeat(64),
      isbn: "i".repeat(64),
      manual_locks: "[]".padEnd(2048, " "),
      quality_profile_id: profileId,
    })
    .where("identity_id", "=", editionId)
    .execute();
  await db
    .updateTable("works")
    .set({ title: "w".repeat(8192), series_name: "s".repeat(8192) })
    .where("identity_id", "=", workId)
    .execute();
  await db
    .updateTable("authors")
    .set({ name: "n".repeat(8192), sort_name: "z".repeat(8192) })
    .where("identity_id", "=", authorId)
    .execute();
  await new AudiobookRepository(db).setNarrators(
    editionId,
    ["A", "B", "C", "D"].map((prefix) => prefix + "x".repeat(4095))
  );
  expect((await readAudiobookAcquisitionMaterial(db, editionId)).materialBindingSha256).toBe(
    await legacyHash()
  );
});

const changes = [
  ["audiobook_editions", "subtitle", "New subtitle"],
  ["audiobook_editions", "language", "nl"],
  ["audiobook_editions", "abridged", 1],
  ["audiobook_editions", "publisher", "New publisher"],
  ["audiobook_editions", "publication_date", "2026-01-02"],
  ["audiobook_editions", "isbn", "9781234567890"],
  ["audiobook_editions", "total_duration_seconds", 42.5],
  ["audiobook_editions", "expected_part_count", 4096],
  ["audiobook_editions", "quality_profile_id", "profile"],
  ["audiobook_editions", "manual_locks", '[ "title" ]'],
  ["works", "title", "New title"],
  ["works", "series_name", "New series"],
  ["works", "series_position", 2.25],
  ["works", "first_published_year", 1999],
  ["authors", "name", "New author"],
  ["authors", "sort_name", "New sort name"],
] as const;
it.each(changes)("binds material %s.%s", async (table, column, value) => {
  const before = await readAudiobookAcquisitionMaterial(db, editionId);
  await sql`update ${sql.table(table)} set ${sql.ref(column)} = ${value === "profile" ? profileId : value}
    where identity_id = ${table === "audiobook_editions" ? editionId : table === "works" ? workId : authorId}`.execute(
    db
  );
  const after = await readAudiobookAcquisitionMaterial(db, editionId);
  expect(after.materialBindingSha256).not.toBe(before.materialBindingSha256);
  expect(after.materialBindingSha256).toBe(await legacyHash());
});
it("binds narrator order and canonical lineage changes", async () => {
  const before = await readAudiobookAcquisitionMaterial(db, editionId);
  const repo = new AudiobookRepository(db);
  await repo.setNarrators(editionId, ["Alpha", "Zulu"]);
  expect((await readAudiobookAcquisitionMaterial(db, editionId)).materialBindingSha256).not.toBe(
    before.materialBindingSha256
  );
  const nextAuthor = await repo.findOrCreateAuthor({ name: "Second author" });
  const nextWork = await repo.findOrCreateWork(nextAuthor, { title: "Second work" });
  await db
    .updateTable("audiobook_editions")
    .set({ work_identity_id: nextWork })
    .where("identity_id", "=", editionId)
    .execute();
  const after = await readAudiobookAcquisitionMaterial(db, editionId);
  expect(after).toMatchObject({ workId: nextWork, authorId: nextAuthor });
  expect(after.materialBindingSha256).toBe(await legacyHash());
  expect(after.materialBindingSha256).not.toBe(before.materialBindingSha256);
});
it.each(["audiobook_editions", "works", "authors"] as const)(
  "keeps %s monitoring operational, not material",
  async (table) => {
    const before = await readAudiobookAcquisitionMaterial(db, editionId);
    await db
      .updateTable(table)
      .set({ monitored: 0 })
      .where(
        "identity_id",
        "=",
        table === "audiobook_editions" ? editionId : table === "works" ? workId : authorId
      )
      .execute();
    expect(await readAudiobookAcquisitionMaterial(db, editionId)).toEqual({
      ...before,
      monitored: false,
    });
  }
);
it("ignores operational timestamps and avoids all unbounded repository readers", async () => {
  const before = await readAudiobookAcquisitionMaterial(db, editionId);
  await db
    .updateTable("audiobook_editions")
    .set({ created_at: "PRIVATE".repeat(20000), updated_at: "later" })
    .where("identity_id", "=", editionId)
    .execute();
  for (const method of ["getEditionRow", "getWork", "getAuthor", "listNarrators"] as const)
    vi.spyOn(AudiobookRepository.prototype, method).mockImplementation(() => {
      throw new Error("unbounded reader");
    });
  expect(await readAudiobookAcquisitionMaterial(db, editionId)).toEqual(before);
});
it("uses one owning transaction for root reads and reuses an existing SQLite transaction", async () => {
  const spy = vi.spyOn(identity, "getAudiobookEditionIdentityMetadata");
  await readAudiobookAcquisitionMaterial(db, editionId);
  expect(spy.mock.calls[0]![0].isTransaction).toBe(true);
  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable("audiobook_editions")
      .set({ subtitle: "Uncommitted" })
      .where("identity_id", "=", editionId)
      .execute();
    const actual = await readAudiobookAcquisitionMaterial(trx, editionId);
    expect(spy.mock.calls.at(-1)![0]).toBe(trx);
    expect(actual.materialBindingSha256).toBe(
      hash(await audiobookImportBinding(trx, editionId, 2))
    );
  });
});

const oversized = [
  ...["subtitle", "language", "publisher"].map(
    (field) => ["audiobook_editions", field, 8192] as const
  ),
  ["audiobook_editions", "manual_locks", 2048],
  ["audiobook_editions", "publication_date", 64],
  ["audiobook_editions", "isbn", 64],
  ["audiobook_editions", "quality_profile_id", 36],
  ["works", "title", 8192],
  ["works", "series_name", 8192],
  ["authors", "name", 8192],
  ["authors", "sort_name", 8192],
  ["audiobook_editions", "total_duration_seconds", 8192],
  ["audiobook_editions", "work_identity_id", 36],
  ["works", "author_identity_id", 36],
  ["works", "series_position", 64],
  ["works", "first_published_year", 64],
  ["audiobook_editions", "monitored", 64],
] as const;
it.each(oversized)("never hydrates oversized %s.%s", async (table, column, limit) => {
  const privateValue = "\u00e9".repeat(limit + 100);
  // SQLite FK checks are disabled only for this isolated corrupt-row fixture.
  await sql`pragma foreign_keys = off`.execute(db);
  await sql`update ${sql.table(table)} set ${sql.ref(column)} = ${privateValue}
    where identity_id = ${table === "audiobook_editions" ? editionId : table === "works" ? workId : authorId}`.execute(
    db
  );
  let leaked = false;
  const observed = db.withPlugin({
    transformQuery: (args) => args.node,
    async transformResult(args) {
      if (JSON.stringify(args.result.rows).includes(privateValue)) leaked = true;
      return args.result;
    },
  });
  await expect(readAudiobookAcquisitionMaterial(observed, editionId)).rejects.toBeInstanceOf(
    AudiobookAcquisitionMaterialError
  );
  expect(leaked).toBe(false);
});
it.each([
  ["audiobook_editions", "monitored", 2],
  ["works", "monitored", -1],
  ["authors", "monitored", 2],
  ["audiobook_editions", "expected_part_count", 4097],
  ["audiobook_editions", "expected_part_count", 1.5],
  ["audiobook_editions", "manual_locks", "not-json"],
  ["audiobook_editions", "abridged", 2],
  ["audiobook_editions", "total_duration_seconds", Infinity],
  ["works", "series_position", Infinity],
  ["works", "first_published_year", Infinity],
  ["works", "series_position", "not-a-number"],
] as const)("fails closed for invalid %s.%s (%s)", async (table, field, value) => {
  await sql`update ${sql.table(table)} set ${sql.ref(field)} = ${value}
    where identity_id = ${table === "audiobook_editions" ? editionId : table === "works" ? workId : authorId}`.execute(
    db
  );
  await expect(readAudiobookAcquisitionMaterial(db, editionId)).rejects.toBeInstanceOf(
    AudiobookAcquisitionMaterialError
  );
});
it.each(["edition", "work", "author"])("rejects noncanonical %s identity kinds", async (level) => {
  await db
    .updateTable("media_identities")
    .set({ kind: "movie" })
    .where("id", "=", level === "edition" ? editionId : level === "work" ? workId : authorId)
    .execute();
  await expect(readAudiobookAcquisitionMaterial(db, editionId)).rejects.toBeInstanceOf(
    AudiobookAcquisitionMaterialError
  );
});
it.each(["malformed", "missing"])("rejects %s Edition IDs", async (mode) => {
  await expect(
    readAudiobookAcquisitionMaterial(db, mode === "missing" ? randomUUID() : "invalid")
  ).rejects.toBeInstanceOf(AudiobookAcquisitionMaterialError);
});
it("fails closed on malformed parent IDs", async () => {
  await sql`pragma foreign_keys = off`.execute(db);
  await db
    .updateTable("works")
    .set({ author_identity_id: "invalid" })
    .where("identity_id", "=", workId)
    .execute();
  await expect(readAudiobookAcquisitionMaterial(db, editionId)).rejects.toBeInstanceOf(
    AudiobookAcquisitionMaterialError
  );
});
it("rejects an excessive narrator count without hydrating private credits", async () => {
  await db.deleteFrom("audiobook_narrators").where("edition_identity_id", "=", editionId).execute();
  for (let position = 0; position < 129; position++)
    await db
      .insertInto("audiobook_narrators")
      .values({
        edition_identity_id: editionId,
        position,
        name: "Private credit",
        sort_name: "private credit",
      })
      .execute();
  let leaked = false;
  const observed = db.withPlugin({
    transformQuery: (args) => args.node,
    async transformResult(args) {
      leaked ||= JSON.stringify(args.result.rows).includes("Private credit");
      return args.result;
    },
  });
  await expect(readAudiobookAcquisitionMaterial(observed, editionId)).rejects.toBeInstanceOf(
    AudiobookAcquisitionMaterialError
  );
  expect(leaked).toBe(false);
});
it.each(["name", "sort_name", "aggregate"] as const)(
  "rejects narrator %s byte overflow before hydrating credits",
  async (mode) => {
    await db
      .deleteFrom("audiobook_narrators")
      .where("edition_identity_id", "=", editionId)
      .execute();
    const privateValue = "PRIVATE" + "x".repeat(mode === "aggregate" ? 4000 : 4096);
    for (let position = 0; position < (mode === "aggregate" ? 5 : 1); position++)
      await db
        .insertInto("audiobook_narrators")
        .values({
          edition_identity_id: editionId,
          position,
          name: mode === "sort_name" ? "Name" : privateValue,
          sort_name: mode === "name" ? "sort" : privateValue,
        })
        .execute();
    let leaked = false;
    const observed = db.withPlugin({
      transformQuery: (args) => args.node,
      async transformResult(args) {
        leaked ||= JSON.stringify(args.result.rows).includes(privateValue);
        return args.result;
      },
    });
    await expect(readAudiobookAcquisitionMaterial(observed, editionId)).rejects.toBeInstanceOf(
      AudiobookAcquisitionMaterialError
    );
    expect(leaked).toBe(false);
  }
);

it.skipIf(!process.env["TEST_POSTGRES_URL"])(
  "uses a repeatable PostgreSQL root snapshot and rejects an existing read-committed transaction",
  async () => {
    const pg = await createPostgresTestDb();
    if (!pg) throw new Error("PostgreSQL context unavailable");
    try {
      const repo = new AudiobookRepository(pg.handle.db);
      const author = await repo.findOrCreateAuthor({ name: "PG author" });
      const work = await repo.findOrCreateWork(author, { title: "PG work" });
      const ed = await repo.createEdition({ workIdentityId: work });
      const original = identity.getAudiobookEditionIdentityMetadata;
      let rootIsolation: string | undefined;
      const spy = vi
        .spyOn(identity, "getAudiobookEditionIdentityMetadata")
        .mockImplementation(async (trx, id) => {
          rootIsolation = (
            await sql<{ transaction_isolation: string }>`show transaction_isolation`.execute(trx)
          ).rows[0]!.transaction_isolation;
          return original(trx, id);
        });
      await readAudiobookAcquisitionMaterial(pg.handle.db, ed);
      expect(spy.mock.calls[0]![0].isTransaction).toBe(true);
      expect(rootIsolation).toBe("repeatable read");
      await expect(
        pg.handle.db
          .transaction()
          .setIsolationLevel("read committed")
          .execute((trx) => readAudiobookAcquisitionMaterial(trx, ed))
      ).rejects.toBeInstanceOf(AudiobookAcquisitionMaterialError);
      for (const isolation of ["repeatable read", "serializable"] as const)
        await pg.handle.db
          .transaction()
          .setIsolationLevel(isolation)
          .execute(async (trx) => {
            expect((await readAudiobookAcquisitionMaterial(trx, ed)).editionId).toBe(ed);
          });
    } finally {
      await pg.cleanup();
    }
  }
);
