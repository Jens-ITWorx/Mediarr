import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { nowIso, sql, type Db } from "@mediarr/database";
import { createSqliteTestDb, testDialects } from "@mediarr/database/testing";
import * as intentModule from "./acquisition-intent.js";
import { mintTestCapability } from "@mediarr/effects/testing";
import { AudiobookRepository } from "./repository.js";
import { audiobookImportBinding } from "./fulfillment.js";
import {
  AudiobookAcquisitionIntentError,
  parseAudiobookAcquisitionPayload,
  serializeAudiobookAcquisitionPayload,
  readAudiobookAcquisitionIntent,
  recordAudiobookAcquisitionIntent,
  linkAudiobookAcquisitionPlan,
  completeAudiobookAcquisitionIntent,
  type AudiobookAcquisitionPayload,
} from "./acquisition-intent.js";

let ctx: Awaited<ReturnType<typeof createSqliteTestDb>>, db: Db;
let editionId: string, grabId: string, payload: AudiobookAcquisitionPayload;
const authorize = async () => mintTestCapability("DB_MUTATE");
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  db = ctx.handle.db;
  const repo = new AudiobookRepository(db);
  const author = await repo.findOrCreateAuthor({ name: "Intent fixture author" });
  const work = await repo.findOrCreateWork(author, { title: "Intent fixture work" });
  editionId = await repo.createEdition({ workIdentityId: work });
  grabId = randomUUID();
  await grab(db, grabId);
  payload = {
    version: 1,
    editionId,
    manual: true,
    materialBindingSha256: "a".repeat(64),
    policySha256: "b".repeat(64),
    qualityProfileId: null,
    resolvedProfileId: randomUUID(),
    audioTarget: { version: 1, tier: "lossy", codec: "aac" },
    libraryRoot: path.resolve("intent-library"),
  };
});
afterEach(async () => ctx.cleanup());
async function grab(connection: Db, id: string, resource = `audiobook-edition:${editionId}`) {
  await sql`insert into grabs (id, release_title, resource_ref, status, grabbed_at, correlation_id)
    values (${id}, 'Synthetic Audio', ${resource}, 'pending', ${nowIso()}, ${randomUUID()})`.execute(
    connection
  );
}
const record = () =>
  db
    .transaction()
    .execute((trx) => recordAudiobookAcquisitionIntent(trx, grabId, payload, authorize));
async function plan(connection: Db, id = randomUUID(), edition = editionId) {
  const stamp = nowIso();
  await connection
    .insertInto("import_plans")
    .values({
      id,
      status: "planned",
      plan: "{}",
      correlation_id: randomUUID(),
      created_at: stamp,
      updated_at: stamp,
      completed_at: null,
      error: null,
      op_count: 0,
    })
    .execute();
  await connection
    .insertInto("audiobook_import_fulfillments")
    .values({
      plan_id: id,
      edition_identity_id: edition,
      payload: "{}",
      status: "pending",
      representation_id: null,
      created_at: stamp,
      completed_at: null,
    })
    .execute();
  return id;
}
async function completedProof(id: string, source: "acquired" | "generated" = "acquired") {
  const repo = new AudiobookRepository(db);
  const rep = await repo.createRepresentation({
    editionIdentityId: editionId,
    kind: "single-file",
    source,
  });
  await repo.setRepresentationStatus(rep, "filled", { partCount: 1 });
  const stamp = nowIso();
  await db
    .updateTable("import_plans")
    .set({ status: "completed", completed_at: stamp })
    .where("id", "=", id)
    .execute();
  await db
    .updateTable("audiobook_import_fulfillments")
    .set({ status: "completed", representation_id: rep, completed_at: stamp })
    .where("plan_id", "=", id)
    .execute();
  return rep;
}

it("does not infer acquisition authority from a retained legacy grab", async () => {
  expect(await readAudiobookAcquisitionIntent(db, grabId)).toBeNull();
});

const desiredDescriptor = () => ({
  sequence: 1,
  assignmentSha256: "c".repeat(64),
  rootAuthoritySha256: "d".repeat(64),
});
it("preserves the exact V1 serializer bytes and accepts a closed V2 roundtrip at the same JSON byte bound", () => {
  const exact = `{"version":1,"editionId":"${editionId}","manual":true,"materialBindingSha256":"${"a".repeat(64)}","policySha256":"${"b".repeat(64)}","qualityProfileId":null,"resolvedProfileId":"${payload.resolvedProfileId}","audioTarget":{"version":1,"tier":"lossy","codec":"aac"},"libraryRoot":${JSON.stringify(payload.libraryRoot)}}`;
  expect(serializeAudiobookAcquisitionPayload(payload)).toBe(exact);
  const v2 = { ...payload, version: 2, desiredAssignment: desiredDescriptor() };
  expect(parseAudiobookAcquisitionPayload(JSON.stringify(v2))).toEqual(v2);
  const parsed = parseAudiobookAcquisitionPayload(JSON.stringify(v2));
  const raw = serializeAudiobookAcquisitionPayload(parsed);
  expect(raw).toBe(
    exact.replace('{"version":1', '{"version":2').slice(0, -1) +
      `,"desiredAssignment":${JSON.stringify(desiredDescriptor())}}`
  );
  expect(parseAudiobookAcquisitionPayload(raw.padEnd(16384))).toEqual(v2);
  expect(() => parseAudiobookAcquisitionPayload(raw.padEnd(16385))).toThrow(
    AudiobookAcquisitionIntentError
  );
});

it.each([
  undefined,
  null,
  [],
  {},
  { ...desiredDescriptor(), sequence: 0 },
  { ...desiredDescriptor(), sequence: 2147483648 },
  { ...desiredDescriptor(), sequence: 1.5 },
  { ...desiredDescriptor(), sequence: "1" },
  { ...desiredDescriptor(), assignmentSha256: "A".repeat(64) },
  { ...desiredDescriptor(), rootAuthoritySha256: "g".repeat(64) },
  { ...desiredDescriptor(), assignmentSha256: "c".repeat(63) },
  { sequence: 1, assignmentSha256: "c".repeat(64) },
  { ...desiredDescriptor(), source: "desired" },
  { ...desiredDescriptor(), revision: "e".repeat(64) },
])("refuses malformed V2 desired descriptor %#", (desiredAssignment) => {
  expect(() =>
    parseAudiobookAcquisitionPayload(JSON.stringify({ ...payload, version: 2, desiredAssignment }))
  ).toThrow(AudiobookAcquisitionIntentError);
});
it("refuses V1/descriptor version mixing and V2 extra keys without repairing the envelope", () => {
  for (const value of [
    { ...payload, desiredAssignment: desiredDescriptor() },
    { ...payload, version: 2, desiredAssignment: desiredDescriptor(), source: "desired" },
    { ...payload, version: 3, desiredAssignment: desiredDescriptor() },
  ])
    expect(() => parseAudiobookAcquisitionPayload(JSON.stringify(value))).toThrow(
      AudiobookAcquisitionIntentError
    );
});
it("hashes only stable desired source/sequence/values and changes for profile, root or goal intent", () => {
  const hash: unknown = Reflect.get(intentModule, "audiobookDesiredAssignmentSha256");
  expect(hash).toBeTypeOf("function");
  if (typeof hash !== "function") throw new Error("missing desired hash helper");
  const assignment = { qualityProfileId: null, rootFolderId: null, audioTarget: null };
  const first = hash(1, assignment);
  expect(first).toMatch(/^[a-f0-9]{64}$/);
  expect(first).toBe(
    createHash("sha256")
      .update(JSON.stringify({ source: "desired", sequence: 1, assignment }))
      .digest("hex")
  );
  expect(hash(1, { audioTarget: null, rootFolderId: null, qualityProfileId: null })).toBe(first);
  for (const next of [
    { ...assignment, qualityProfileId: randomUUID() },
    { ...assignment, rootFolderId: randomUUID() },
    { ...assignment, audioTarget: { version: 1, tier: "lossless", codec: "flac" } },
  ])
    expect(hash(1, next)).not.toBe(first);
  expect(hash(2, assignment)).not.toBe(first);
  expect(() => hash(0, assignment)).toThrow();
  expect(() => hash(1, { ...assignment, updated_at: nowIso() })).toThrow();
  expect(() => hash(1, { ...assignment, revision: "f".repeat(64) })).toThrow();
});
it.each([
  { version: 2 },
  { editionId: "not-an-id" },
  { manual: 1 },
  { policySha256: "A".repeat(64) },
  { materialBindingSha256: "x" },
  { qualityProfileId: "" },
  { resolvedProfileId: null },
  { audioTarget: { version: 1, tier: "lossy", codec: "flac" } },
  { libraryRoot: "relative" },
  { libraryRoot: "\u0000/absolute" },
  { extra: true },
  { sourceFiles: [] },
])("refuses malformed payload fields %j", (patch) => {
  expect(() => parseAudiobookAcquisitionPayload(JSON.stringify({ ...payload, ...patch }))).toThrow(
    AudiobookAcquisitionIntentError
  );
});
it("requires exact keys, valid JSON and UTF-8 byte bounds", () => {
  expect(parseAudiobookAcquisitionPayload(JSON.stringify(payload))).toEqual(payload);
  const { manual: _manual, ...missing } = payload;
  for (const raw of [
    "{broken",
    "null",
    "[]",
    JSON.stringify(missing),
    JSON.stringify(payload).padEnd(16385),
    JSON.stringify({ ...payload, libraryRoot: path.resolve("\u00e9".repeat(2049)) }),
  ])
    expect(() => parseAudiobookAcquisitionPayload(raw)).toThrow(AudiobookAcquisitionIntentError);
});
it("retains the original intent and revision across idempotent writes without upgrading policy", async () => {
  const first = await record();
  expect(first.payload).toEqual(payload);
  expect(first.revision).toMatch(/^[a-f0-9]{64}$/);
  expect(await record()).toEqual(first);
  const reordered = Object.fromEntries(
    Object.entries(payload).reverse()
  ) as unknown as AudiobookAcquisitionPayload;
  expect(
    await db
      .transaction()
      .execute((trx) => recordAudiobookAcquisitionIntent(trx, grabId, reordered, authorize))
  ).toEqual(first);
  await expect(
    db
      .transaction()
      .execute((trx) =>
        recordAudiobookAcquisitionIntent(
          trx,
          grabId,
          { ...payload, policySha256: "c".repeat(64) },
          authorize
        )
      )
  ).rejects.toThrow(AudiobookAcquisitionIntentError);
  expect(await readAudiobookAcquisitionIntent(db, grabId)).toEqual(first);
});
it("requires caller transactions for every write", async () => {
  await expect(recordAudiobookAcquisitionIntent(db, grabId, payload, authorize)).rejects.toThrow();
  await expect(linkAudiobookAcquisitionPlan(db, grabId, randomUUID(), authorize)).rejects.toThrow();
  await expect(
    completeAudiobookAcquisitionIntent(db, grabId, randomUUID(), authorize)
  ).rejects.toThrow();
  expect(await readAudiobookAcquisitionIntent(db, grabId)).toBeNull();
});
it.each(["foreign", "not-pending"])("refuses %s grabs", async (mode) => {
  await db
    .updateTable("grabs")
    .set(mode === "foreign" ? { resource_ref: `book-edition:${editionId}` } : { status: "sent" })
    .where("id", "=", grabId)
    .execute();
  await expect(record()).rejects.toThrow(AudiobookAcquisitionIntentError);
});
it("links one owned plan and completes only matching fulfilled acquired media, idempotently", async () => {
  await record();
  const id = await plan(db);
  const link = () =>
    db.transaction().execute((trx) => linkAudiobookAcquisitionPlan(trx, grabId, id, authorize));
  const linked = await link();
  expect(linked).toMatchObject({ status: "journaled", planId: id, representationId: null });
  expect(await link()).toEqual(linked);
  await expect(
    db
      .transaction()
      .execute((trx) => completeAudiobookAcquisitionIntent(trx, grabId, randomUUID(), authorize))
  ).rejects.toThrow(AudiobookAcquisitionIntentError);
  const rep = await completedProof(id);
  const complete = () =>
    db
      .transaction()
      .execute((trx) => completeAudiobookAcquisitionIntent(trx, grabId, rep, authorize));
  const result = await complete();
  expect(result).toMatchObject({ status: "completed", representationId: rep });
  expect(await complete()).toEqual(result);
});
it("rejects foreign plans and refuses sharing a plan between grabs", async () => {
  await record();
  const foreign = await plan(db, randomUUID(), randomUUID());
  await expect(
    db.transaction().execute((trx) => linkAudiobookAcquisitionPlan(trx, grabId, foreign, authorize))
  ).rejects.toThrow();
  const own = await plan(db);
  await db
    .transaction()
    .execute((trx) => linkAudiobookAcquisitionPlan(trx, grabId, own, authorize));
  const second = randomUUID();
  await grab(db, second);
  await db
    .transaction()
    .execute((trx) => recordAudiobookAcquisitionIntent(trx, second, payload, authorize));
  await expect(
    db.transaction().execute((trx) => linkAudiobookAcquisitionPlan(trx, second, own, authorize))
  ).rejects.toThrow();
  expect((await readAudiobookAcquisitionIntent(db, second))?.status).toBe("pending");
});
it("rejects generated representations despite otherwise completed SQL proof", async () => {
  await record();
  const id = await plan(db);
  await db.transaction().execute((trx) => linkAudiobookAcquisitionPlan(trx, grabId, id, authorize));
  const rep = await completedProof(id, "generated");
  await expect(
    db
      .transaction()
      .execute((trx) => completeAudiobookAcquisitionIntent(trx, grabId, rep, authorize))
  ).rejects.toThrow(AudiobookAcquisitionIntentError);
});
it.each(["record", "link", "complete"])(
  "rolls back %s after final capability revocation",
  async (operation) => {
    let id = "",
      rep = "";
    if (operation !== "record") {
      await record();
      id = await plan(db);
    }
    if (operation === "complete") {
      await db
        .transaction()
        .execute((trx) => linkAudiobookAcquisitionPlan(trx, grabId, id, authorize));
      rep = await completedProof(id);
    }
    const before = await readAudiobookAcquisitionIntent(db, grabId);
    let grants = 0;
    const revoke = async () => (++grants === 1 ? mintTestCapability("DB_MUTATE") : null);
    await expect(
      db
        .transaction()
        .execute((trx) =>
          operation === "record"
            ? recordAudiobookAcquisitionIntent(trx, grabId, payload, revoke)
            : operation === "link"
              ? linkAudiobookAcquisitionPlan(trx, grabId, id, revoke)
              : completeAudiobookAcquisitionIntent(trx, grabId, rep, revoke)
        )
    ).rejects.toThrow();
    expect(await readAudiobookAcquisitionIntent(db, grabId)).toEqual(before);
  }
);

for (const dialect of await testDialects()) {
  it.each([1, 2] as const)(
    `persists original V%s SQL authority through link, completion and exact recovery replay [${dialect.name}]`,
    async (version) => {
      const context = await dialect.create();
      const connection = context.handle.db;
      try {
        const repo = new AudiobookRepository(connection);
        const author = await repo.findOrCreateAuthor({ name: "Versioned intent author" });
        const work = await repo.findOrCreateWork(author, { title: "Versioned intent work" });
        const edition = await repo.createEdition({ workIdentityId: work });
        const ownedGrab = randomUUID();
        await grab(connection, ownedGrab, `audiobook-edition:${edition}`);
        const material = await audiobookImportBinding(connection, edition, 2);
        const materialBindingSha256 = createHash("sha256").update(material).digest("hex");
        const original = parseAudiobookAcquisitionPayload(
          JSON.stringify({
            ...payload,
            editionId: edition,
            version,
            materialBindingSha256,
            ...(version === 2 ? { qualityProfileId: randomUUID() } : {}),
            ...(version === 2 ? { desiredAssignment: desiredDescriptor() } : {}),
          })
        );
        const canonical = serializeAudiobookAcquisitionPayload(original);
        const recorded = await connection
          .transaction()
          .execute((trx) => recordAudiobookAcquisitionIntent(trx, ownedGrab, original, authorize));
        expect(recorded.rawPayload).toBe(canonical);
        const raw = canonical.padEnd(16384, " ");
        await connection
          .updateTable("audiobook_acquisition_intents")
          .set({ payload: raw })
          .where("grab_id", "=", ownedGrab)
          .execute();
        const planId = await plan(connection, randomUUID(), edition);
        await connection
          .transaction()
          .execute((trx) => linkAudiobookAcquisitionPlan(trx, ownedGrab, planId, authorize));
        const representation = await repo.createRepresentation({
          editionIdentityId: edition,
          kind: "single-file",
          source: "acquired",
        });
        await repo.setRepresentationStatus(representation, "filled", { partCount: 1 });
        const stamp = nowIso();
        await connection
          .updateTable("import_plans")
          .set({ status: "completed", completed_at: stamp })
          .where("id", "=", planId)
          .execute();
        await connection
          .updateTable("audiobook_import_fulfillments")
          .set({ status: "completed", representation_id: representation, completed_at: stamp })
          .where("plan_id", "=", planId)
          .execute();
        const complete = () =>
          connection
            .transaction()
            .execute((trx) =>
              completeAudiobookAcquisitionIntent(trx, ownedGrab, representation, authorize)
            );
        const completed = await complete();
        expect(await complete()).toEqual(completed);
        expect((await readAudiobookAcquisitionIntent(connection, ownedGrab))?.rawPayload).toBe(raw);
        expect(await audiobookImportBinding(connection, edition, 2)).toBe(material);
        expect((await repo.getEditionRow(edition))?.quality_profile_id).toBeNull();
        expect(
          await connection
            .transaction()
            .execute((trx) => recordAudiobookAcquisitionIntent(trx, ownedGrab, original, authorize))
        ).toEqual(completed);
        if (version === 2) {
          const changed = parseAudiobookAcquisitionPayload(
            JSON.stringify({
              ...original,
              desiredAssignment: { ...desiredDescriptor(), assignmentSha256: "e".repeat(64) },
            })
          );
          await expect(
            connection
              .transaction()
              .execute((trx) =>
                recordAudiobookAcquisitionIntent(trx, ownedGrab, changed, authorize)
              )
          ).rejects.toThrow(AudiobookAcquisitionIntentError);
          expect(await readAudiobookAcquisitionIntent(connection, ownedGrab)).toEqual(completed);
        }
      } finally {
        await context.cleanup();
      }
    },
    30000
  );
}
it("rejects denied capability before inserting even inside a caller transaction", async () => {
  await expect(
    db
      .transaction()
      .execute((trx) => recordAudiobookAcquisitionIntent(trx, grabId, payload, async () => null))
  ).rejects.toThrow();
  expect(await readAudiobookAcquisitionIntent(db, grabId)).toBeNull();
});
it("bounds corrupt DB JSON in SQL and refuses mismatched retained identity", async () => {
  await record();
  await sql`pragma ignore_check_constraints = on`.execute(db);
  try {
    await db
      .updateTable("audiobook_acquisition_intents")
      .set({ payload: "\u00e9".repeat(8193) })
      .where("grab_id", "=", grabId)
      .execute();
    await expect(readAudiobookAcquisitionIntent(db, grabId)).rejects.toThrow(
      AudiobookAcquisitionIntentError
    );
  } finally {
    await sql`pragma ignore_check_constraints = off`.execute(db);
  }
  await db
    .updateTable("audiobook_acquisition_intents")
    .set({ payload: JSON.stringify(payload), edition_identity_id: randomUUID() })
    .where("grab_id", "=", grabId)
    .execute();
  await expect(readAudiobookAcquisitionIntent(db, grabId)).rejects.toThrow(
    AudiobookAcquisitionIntentError
  );
});
it("advances a future timestamp monotonically when linking", async () => {
  await record();
  const future = new Date(Date.now() + 60_000).toISOString();
  await db
    .updateTable("audiobook_acquisition_intents")
    .set({ updated_at: future })
    .where("grab_id", "=", grabId)
    .execute();
  const id = await plan(db);
  const result = await db
    .transaction()
    .execute((trx) => linkAudiobookAcquisitionPlan(trx, grabId, id, authorize));
  expect(Date.parse(result.updatedAt)).toBeGreaterThan(Date.parse(future));
});

it("accepts exact UTF-8 bounds and retains original stored JSON whitespace", async () => {
  const prefix = path.parse(path.resolve("intent-library")).root;
  const bounded = {
    ...payload,
    libraryRoot: prefix + "x".repeat(4096 - Buffer.byteLength(prefix)),
  };
  expect(parseAudiobookAcquisitionPayload(JSON.stringify(bounded))).toEqual(bounded);
  expect(() =>
    parseAudiobookAcquisitionPayload(
      JSON.stringify({ ...bounded, libraryRoot: bounded.libraryRoot + "x" })
    )
  ).toThrow(AudiobookAcquisitionIntentError);
  await record();
  const raw = JSON.stringify(payload).padEnd(16384, " ");
  await db
    .updateTable("audiobook_acquisition_intents")
    .set({ payload: raw })
    .where("grab_id", "=", grabId)
    .execute();
  expect((await readAudiobookAcquisitionIntent(db, grabId))?.rawPayload).toBe(raw);
});
it.each(["payload", "state", "created", "updated", "grab", "kind"])(
  "fails closed on retained %s corruption",
  async (damage) => {
    await record();
    await sql`pragma ignore_check_constraints = on`.execute(db);
    try {
      if (damage === "grab")
        await db
          .updateTable("grabs")
          .set({ resource_ref: `audiobook-edition:${randomUUID()}` })
          .where("id", "=", grabId)
          .execute();
      else if (damage === "kind")
        await db
          .updateTable("media_identities")
          .set({ kind: "work" })
          .where("id", "=", editionId)
          .execute();
      else
        await db
          .updateTable("audiobook_acquisition_intents")
          .set(
            damage === "payload"
              ? { payload: "{}" }
              : damage === "state"
                ? { status: "journaled" }
                : damage === "created"
                  ? { created_at: "invalid" }
                  : { updated_at: "1900-01-01T00:00:00.000Z" }
          )
          .where("grab_id", "=", grabId)
          .execute();
      await expect(readAudiobookAcquisitionIntent(db, grabId)).rejects.toThrow(
        AudiobookAcquisitionIntentError
      );
    } finally {
      await sql`pragma ignore_check_constraints = off`.execute(db);
    }
  }
);
it("does not read a missing grab as pending authority or a non-Audio Edition as canonical", async () => {
  await expect(
    db
      .transaction()
      .execute((trx) => recordAudiobookAcquisitionIntent(trx, randomUUID(), payload, authorize))
  ).rejects.toThrow(AudiobookAcquisitionIntentError);
  await db
    .updateTable("media_identities")
    .set({ kind: "work" })
    .where("id", "=", editionId)
    .execute();
  await expect(record()).rejects.toThrow(AudiobookAcquisitionIntentError);
});
it("atomically rolls back the caller's grab and intent together", async () => {
  const other = randomUUID();
  await expect(
    db.transaction().execute(async (trx) => {
      await grab(trx, other);
      await recordAudiobookAcquisitionIntent(trx, other, payload, authorize);
      throw new Error("caller rollback");
    })
  ).rejects.toThrow("caller rollback");
  expect(await db.selectFrom("grabs").select("id").where("id", "=", other).execute()).toEqual([]);
  expect(await readAudiobookAcquisitionIntent(db, other)).toBeNull();
});
it("does not link a journal without the Audiobook fulfillment row", async () => {
  await record();
  const id = await plan(db);
  await db.deleteFrom("audiobook_import_fulfillments").where("plan_id", "=", id).execute();
  await expect(
    db.transaction().execute((trx) => linkAudiobookAcquisitionPlan(trx, grabId, id, authorize))
  ).rejects.toThrow(AudiobookAcquisitionIntentError);
});
it.each(["plan", "fulfillment", "foreign-representation", "unfilled"])(
  "requires complete %s proof",
  async (damage) => {
    await record();
    const id = await plan(db);
    await db
      .transaction()
      .execute((trx) => linkAudiobookAcquisitionPlan(trx, grabId, id, authorize));
    const rep = await completedProof(id);
    if (damage === "plan")
      await db
        .updateTable("import_plans")
        .set({ status: "executing", completed_at: null })
        .where("id", "=", id)
        .execute();
    if (damage === "fulfillment")
      await db
        .updateTable("audiobook_import_fulfillments")
        .set({ status: "pending", representation_id: null, completed_at: null })
        .where("plan_id", "=", id)
        .execute();
    if (damage === "foreign-representation") {
      const repo = new AudiobookRepository(db);
      const edition = await repo.getEditionRow(editionId);
      const foreignEdition = await repo.createEdition({
        workIdentityId: edition!.work_identity_id,
        language: "fr",
      });
      await db
        .updateTable("audiobook_representations")
        .set({ edition_identity_id: foreignEdition })
        .where("id", "=", rep)
        .execute();
    }
    if (damage === "unfilled")
      await db
        .updateTable("audiobook_representations")
        .set({ status: "incomplete" })
        .where("id", "=", rep)
        .execute();
    await expect(
      db
        .transaction()
        .execute((trx) => completeAudiobookAcquisitionIntent(trx, grabId, rep, authorize))
    ).rejects.toThrow(AudiobookAcquisitionIntentError);
  }
);
it.each(["record", "link", "complete"])(
  "rejects late %s proof drift even when the grant remains valid",
  async (operation) => {
    let id = "",
      rep = "";
    if (operation !== "record") {
      await record();
      id = await plan(db);
    }
    if (operation === "complete") {
      await db
        .transaction()
        .execute((trx) => linkAudiobookAcquisitionPlan(trx, grabId, id, authorize));
      rep = await completedProof(id);
    }
    const before = await readAudiobookAcquisitionIntent(db, grabId);
    let grants = 0;
    const drift = async (trx?: Db) => {
      if (++grants === 2) {
        if (operation === "record")
          await trx!
            .updateTable("grabs")
            .set({ status: "sent" })
            .where("id", "=", grabId)
            .execute();
        if (operation === "link")
          await trx!
            .updateTable("audiobook_import_fulfillments")
            .set({ edition_identity_id: randomUUID() })
            .where("plan_id", "=", id)
            .execute();
        if (operation === "complete")
          await trx!
            .updateTable("audiobook_representations")
            .set({ source: "generated" })
            .where("id", "=", rep)
            .execute();
      }
      return mintTestCapability("DB_MUTATE");
    };
    await expect(
      db
        .transaction()
        .execute((trx) =>
          operation === "record"
            ? recordAudiobookAcquisitionIntent(trx, grabId, payload, drift)
            : operation === "link"
              ? linkAudiobookAcquisitionPlan(trx, grabId, id, drift)
              : completeAudiobookAcquisitionIntent(trx, grabId, rep, drift)
        )
    ).rejects.toThrow(AudiobookAcquisitionIntentError);
    expect(await readAudiobookAcquisitionIntent(db, grabId)).toEqual(before);
  }
);
