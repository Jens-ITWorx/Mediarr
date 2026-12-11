import { randomUUID } from "node:crypto";
import {
  lstat,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lockBookIsbnWrite, nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import * as storage from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { admitBookImport, captureBookImportPayload, fulfillBookImport } from "./fulfillment.js";
import { readBookImportTemplates } from "./import-naming.js";
import { BookImporter } from "./import.js";
import {
  assertBookOrganizationMetadata,
  BookOrganizationConflict,
  parseBookOrganizationEvidence,
  parseBookOrganizationRenamePayload,
  readBookOrganizationBinding,
} from "./organization.js";

let ctx: TestDbContext, root: string, temporaryRoot: string, library: string, incoming: string;
let workIdentityId: string, editionId: string, fileAssetId: string, originalPlanId: string;
const bytes = Buffer.from("synthetic qualified Book organization receipt fixture\n");
const authorize = async () => mintTestCapability("DB_MUTATE", "test.book-organization");
const checked = (file: string) => {
  const relative = path.relative(root, file);
  if (
    !path.isAbsolute(file) ||
    !relative ||
    path.isAbsolute(relative) ||
    relative.split(path.sep).includes("..")
  )
    throw new Error("Book organization fixture escaped disposable root");
  return file;
};
const scope = () => ({
  workIdentityId,
  editionId,
  fileAssetId,
  format: "epub" as const,
  libraryRoot: library,
});
const read = () => readBookOrganizationBinding(ctx.handle.db, scope());

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  temporaryRoot = await realpath(tmpdir());
  root = await mkdtemp(path.join(temporaryRoot, "mediarr-book-organization-"));
  library = checked(path.join(root, "library"));
  await mkdir(library);
  incoming = checked(path.join(root, "incoming.epub"));
  await writeFile(incoming, bytes);
  const books = new BookRepository(ctx.handle.db);
  workIdentityId = await books.addWork(await books.createAuthor({ name: "Author" }), {
    title: "Title",
  });
  editionId = await books.addEdition(workIdentityId, {
    kind: "ebook",
    isbn: "9780306406157",
    language: "en",
  });
  const targetPath = checked(path.join(library, "Title.epub"));
  const plan = await storage.planImport({
    files: [
      {
        sourcePath: incoming,
        targetPath,
        role: "media",
        sourceContentSha256: (await storage.sourceContentSnapshot(incoming)).sha256,
      },
    ],
    policy: { preferHardlink: false, allowReflink: false, allowMove: false },
    preserveSource: true,
  });
  plan.captureTargetIdentity = true;
  const payload = await captureBookImportPayload(ctx.handle.db, plan, {
    editionId,
    libraryRoot: library,
    containment: await storage.captureTargetContainment(library, targetPath),
    templates: await readBookImportTemplates(ctx.handle.db),
    format: "epub",
    provenance: { kind: "direct" },
  });
  const executor = new storage.ImportExecutor(ctx.handle.db, {
    authorizeWrite: testWriteAuthorizer(),
  });
  await executor.createPlan(plan, (trx) => admitBookImport(trx, payload));
  expect((await executor.execute(plan.id)).status).toBe("completed");
  const fulfilled = await fulfillBookImport(
    ctx.handle.db,
    plan.id,
    {
      editionId,
      workIdentityId,
      libraryRoot: library,
    },
    authorize
  );
  originalPlanId = plan.id;
  fileAssetId = fulfilled.fileAssetId;
});

afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.cleanup();
  if (
    path.dirname(root) !== temporaryRoot ||
    !path.basename(root).startsWith("mediarr-book-organization-") ||
    (await lstat(root)).isSymbolicLink() ||
    (await realpath(root)) !== root
  )
    throw new Error("Unsafe Book organization fixture cleanup");
  await rm(root, { recursive: true, force: true });
});

async function renamePayload(targetName = "Renamed.epub") {
  const evidence = await read();
  const target = checked(path.join(library, targetName));
  const plan = await storage.planImport({
    probeCapabilities: false,
    files: [
      {
        sourcePath: evidence.asset.path,
        targetPath: target,
        role: "media",
        sourceContentSha256: evidence.source.sha256,
      },
    ],
    policy: { preferHardlink: false, allowReflink: false, allowMove: true },
    preserveSource: false,
  });
  plan.captureTargetIdentity = true;
  plan.files[0]!.sourceLinkCount = 1;
  return parseBookOrganizationRenamePayload({
    version: 1,
    kind: "book-organization",
    originalPlanId,
    previousPlanId: evidence.latest.renameCount ? evidence.latest.planId : null,
    source: evidence,
    targetContainment: await storage.captureTargetContainment(library, target),
    plan,
  });
}

async function insertOperation(
  payload: Awaited<ReturnType<typeof renamePayload>>,
  status: "planned" | "completed" = "planned"
) {
  await new storage.ImportExecutor(ctx.handle.db, {
    authorizeWrite: testWriteAuthorizer(),
  }).createPlan(payload.plan);
  await ctx.handle.db
    .insertInto("rename_operations")
    .values({
      plan_id: payload.plan.id,
      resource_ref: `book-edition:${editionId}`,
      file_asset_id: fileAssetId,
      active_file_asset_id: status === "completed" ? null : fileAssetId,
      payload: JSON.stringify(payload),
      status,
      actor_id: null,
      error: null,
      created_at: nowIso(),
      updated_at: nowIso(),
    })
    .execute();
}

// SQL lineage fixtures exercise proof parsing, not the native mover. The original import above
// always uses the actual executor, and each synthetic link still needs a full shared journal proof.
async function sqlCompletedReceipt(payload: Awaited<ReturnType<typeof renamePayload>>) {
  const db = ctx.handle.db;
  await new storage.ImportExecutor(db, { authorizeWrite: testWriteAuthorizer() }).createPlan(
    payload.plan
  );
  await rename(checked(payload.source.asset.path), checked(payload.plan.files[0]!.targetPath));
  const now = nowIso();
  const steps = await db
    .selectFrom("file_operations")
    .selectAll()
    .where("plan_id", "=", payload.plan.id)
    .execute();
  for (const step of steps) {
    const expected = JSON.parse(step.expected);
    if (step.kind === "place") expected.targetReceipt = payload.source.latest.receipt;
    await db
      .updateTable("file_operations")
      .set({
        state: "done",
        attempt: 1,
        started_at: now,
        finished_at: now,
        expected: JSON.stringify(expected),
      })
      .where("id", "=", step.id)
      .execute();
  }
  await db
    .updateTable("import_plans")
    .set({ status: "completed", completed_at: now, updated_at: now })
    .where("id", "=", payload.plan.id)
    .execute();
}

async function sqlCompletedLink(targetName: string) {
  const payload = await renamePayload(targetName),
    db = ctx.handle.db;
  await sqlCompletedReceipt(payload);
  await db
    .updateTable("file_assets")
    .set({ path: payload.plan.files[0]!.targetPath })
    .where("id", "=", fileAssetId)
    .execute();
  await db
    .updateTable("ownership_claims")
    .set({ path: payload.plan.files[0]!.targetPath })
    .where("owner_kind", "=", "library")
    .where("owner_ref", "=", fileAssetId)
    .execute();
  await insertOperation(payload, "completed");
  return payload;
}

it("retains a valid plan lineage when current naming returns to the original pathname", async () => {
  const original = await read();
  const first = await sqlCompletedLink("Renamed.epub");
  const second = await sqlCompletedLink("Title.epub");
  const reverted = await read();
  expect(reverted.asset.path).toBe(original.asset.path);
  expect(reverted.asset.id).toBe(fileAssetId);
  expect(reverted.original).toEqual(original.original);
  expect(reverted.latest).toMatchObject({
    planId: second.plan.id,
    path: original.asset.path,
    renameCount: 2,
  });
  expect(first.plan.id).not.toBe(second.plan.id);
  await ctx.handle.db.transaction().execute(async (trx) => {
    await lockBookIsbnWrite(trx);
    await assertBookOrganizationMetadata(trx, reverted);
  });
});

it("reads the qualified original receipt without writes and round-trips strict serializable evidence", async () => {
  const before = await ctx.handle.db
    .selectFrom("file_operations")
    .selectAll()
    .orderBy("id")
    .execute();
  const evidence = await read();
  expect(evidence).toMatchObject({
    version: 1,
    scope: scope(),
    binding: { editionId, workId: workIdentityId, isbn: "9780306406157" },
    original: { planId: originalPlanId },
    latest: { planId: originalPlanId, renameCount: 0 },
    asset: { id: fileAssetId, linkCount: 1 },
    source: { sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
  });
  expect(evidence.latest.receipt).toEqual(evidence.original.receipt);
  expect(parseBookOrganizationEvidence(JSON.parse(JSON.stringify(evidence)))).toEqual(evidence);
  await ctx.handle.db.transaction().execute(async (trx) => {
    await lockBookIsbnWrite(trx);
    await assertBookOrganizationMetadata(trx, evidence);
  });
  expect(
    await ctx.handle.db.selectFrom("file_operations").selectAll().orderBy("id").execute()
  ).toEqual(before);
  expect(await readFile(evidence.asset.path)).toEqual(bytes);
  expect(await readFile(incoming)).toEqual(bytes);
});

it("reads an actual BookImporter EPUB in nested Author/Title folders using shared portable containment", async () => {
  const db = ctx.handle.db,
    books = new BookRepository(db);
  const work = await books.addWork(await books.createAuthor({ name: "Nested Author" }), {
    title: "Nested Title",
  });
  const edition = await books.addEdition(work, {
    kind: "ebook",
    isbn: "9780765326355",
    language: "en",
  });
  const source = checked(path.join(root, "Nested Author - Nested Title.epub"));
  const zip = new AdmZip();
  zip.addFile("mimetype", Buffer.from("application/epub+zip"));
  zip.addFile(
    "META-INF/container.xml",
    Buffer.from('<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>')
  );
  zip.addFile(
    "content.opf",
    Buffer.from(
      '<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Nested Title</dc:title><dc:creator>Nested Author</dc:creator><dc:language>en</dc:language><dc:identifier>9780765326355</dc:identifier></metadata></package>'
    )
  );
  const contents = zip.toBuffer();
  await writeFile(source, contents);
  const imported = await new BookImporter(db, {
    libraryRoot: library,
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    preserveSource: false,
    authorizeWrite: testWriteAuthorizer(),
    authorizeMetadata: authorize,
    extractCover: false,
  }).import(source, { editionId: edition, workIdentityId: work });
  expect(imported.status, imported.reason ?? undefined).toBe("imported");
  const mapping = await db
    .selectFrom("edition_format_assets")
    .select("file_asset_id")
    .where("edition_id", "=", edition)
    .executeTakeFirstOrThrow();
  const evidence = await readBookOrganizationBinding(db, {
    workIdentityId: work,
    editionId: edition,
    fileAssetId: mapping.file_asset_id,
    format: "epub",
    libraryRoot: library,
  });
  expect(evidence.containment.relativePath).toContain("/");
  expect(evidence.containment.relativePath).not.toContain("\\");
  expect(evidence.asset.path).toBe(imported.targetPath);
  expect(await readFile(checked(evidence.asset.path))).toEqual(contents);
});

it("captures current descriptive metadata/templates without requiring the original naming", async () => {
  const before = await read();
  await ctx.handle.db
    .updateTable("works")
    .set({ title: "New title" })
    .where("identity_id", "=", workIdentityId)
    .execute();
  await ctx.handle.db
    .insertInto("app_settings")
    .values({ key: "naming.bookFile", value: "{Title} - {Language}", updated_at: nowIso() })
    .execute();
  const current = await read();
  expect(current.binding.title).toBe("New title");
  expect(current.naming.templates.bookFile).toBe("{Title} - {Language}");
  expect(current.original).toEqual(before.original);
  expect(current.revision).not.toBe(before.revision);
  await expect(assertBookOrganizationMetadata(ctx.handle.db, before)).rejects.toBeInstanceOf(
    BookOrganizationConflict
  );
});

it("refuses raw ISBN drift and forged evidence revisions", async () => {
  const evidence = await read();
  expect(() =>
    parseBookOrganizationEvidence({
      ...evidence,
      binding: { ...evidence.binding, title: "Forged" },
    })
  ).toThrow();
  expect(() => parseBookOrganizationEvidence({ ...evidence, override: true })).toThrow();
  await ctx.handle.db
    .updateTable("book_editions")
    .set({ isbn: "0306406152" })
    .where("id", "=", editionId)
    .execute();
  await expect(read()).rejects.toBeInstanceOf(BookOrganizationConflict);
  await expect(assertBookOrganizationMetadata(ctx.handle.db, evidence)).rejects.toBeInstanceOf(
    BookOrganizationConflict
  );
});

it("refuses legacy origin and a pending fulfillment even when no job exists", async () => {
  const before = await read();
  await ctx.handle.db
    .updateTable("book_import_fulfillments")
    .set({ status: "pending", file_asset_id: null, completed_at: null })
    .where("plan_id", "=", originalPlanId)
    .execute();
  await expect(read()).rejects.toBeInstanceOf(BookOrganizationConflict);
  await expect(assertBookOrganizationMetadata(ctx.handle.db, before)).rejects.toBeInstanceOf(
    BookOrganizationConflict
  );
  await ctx.handle.db
    .deleteFrom("book_import_fulfillments")
    .where("plan_id", "=", originalPlanId)
    .execute();
  await expect(read()).rejects.toBeInstanceOf(BookOrganizationConflict);
});

it("refuses shared mappings, physical ownership, and real hardlinks", async () => {
  const db = ctx.handle.db,
    evidence = await read();
  const other = await new BookRepository(db).addEdition(workIdentityId, {
    kind: "ebook",
    language: "en",
  });
  await new BookRepository(db).attachFormatAsset(other, fileAssetId, "epub");
  await expect(read()).rejects.toBeInstanceOf(BookOrganizationConflict);
  await db.deleteFrom("edition_format_assets").where("edition_id", "=", other).execute();
  const owner = await db
    .selectFrom("ownership_claims")
    .selectAll()
    .where("owner_ref", "=", fileAssetId)
    .executeTakeFirstOrThrow();
  const id = randomUUID();
  await db
    .insertInto("ownership_claims")
    .values({ ...owner, id, owner_kind: "torrent", owner_ref: randomUUID() })
    .execute();
  await expect(read()).rejects.toBeInstanceOf(BookOrganizationConflict);
  await db.deleteFrom("ownership_claims").where("id", "=", id).execute();
  await link(checked(evidence.asset.path), checked(path.join(root, "seeding.epub")));
  await expect(read()).rejects.toBeInstanceOf(BookOrganizationConflict);
});

it("refuses same-byte replacement objects and never hashes inside a caller transaction", async () => {
  const evidence = await read();
  await ctx.handle.db.transaction().execute(async (trx) => {
    await expect(readBookOrganizationBinding(trx, scope())).rejects.toBeInstanceOf(
      BookOrganizationConflict
    );
  });
  await rename(checked(evidence.asset.path), checked(path.join(root, "original.epub")));
  await writeFile(checked(evidence.asset.path), bytes);
  await expect(read()).rejects.toBeInstanceOf(BookOrganizationConflict);
  expect(await readFile(checked(path.join(root, "original.epub")))).toEqual(bytes);
});

it("latches metadata drift occurring during the actual outside-transaction hash", async () => {
  const snapshot = storage.sourceContentSnapshot;
  let changed = false;
  vi.spyOn(storage, "sourceContentSnapshot").mockImplementation(async (...args) => {
    const result = await snapshot(...args);
    if (!changed && args[0] !== incoming) {
      changed = true;
      await ctx.handle.db
        .updateTable("works")
        .set({ title: "Changed during hash" })
        .where("identity_id", "=", workIdentityId)
        .execute();
    }
    return result;
  });
  await expect(read()).rejects.toBeInstanceOf(BookOrganizationConflict);
  expect(changed).toBe(true);
});

it("refuses configured-root replacement despite identical bytes inside the replacement", async () => {
  const evidence = await read();
  const backup = checked(path.join(root, "original-library"));
  await rename(checked(library), backup);
  await mkdir(checked(library));
  await writeFile(checked(evidence.asset.path), bytes);
  await expect(read()).rejects.toBeInstanceOf(BookOrganizationConflict);
  expect(await readFile(checked(path.join(backup, "Title.epub")))).toEqual(bytes);
});

describe("strict rename payload and receipt lineage", () => {
  it("rejects non-move, cross-device, source, hash, scope and previous-link substitutions", async () => {
    const payload = await renamePayload();
    expect(parseBookOrganizationRenamePayload(JSON.stringify(payload))).toEqual(payload);
    for (const mutate of [
      (value: typeof payload) => {
        value.plan.files[0]!.strategy = "copy";
      },
      (value: typeof payload) => {
        value.plan.files[0]!.crossDevice = true;
      },
      (value: typeof payload) => {
        value.plan.files[0]!.sourcePath = incoming;
      },
      (value: typeof payload) => {
        value.plan.files[0]!.sourceContentSha256 = "0".repeat(64);
      },
      (value: typeof payload) => {
        value.originalPlanId = randomUUID();
      },
      (value: typeof payload) => {
        value.previousPlanId = randomUUID();
      },
      (value: typeof payload) => {
        value.plan.preserveSource = true;
      },
      (value: typeof payload) => {
        value.targetContainment.relativePath = "../escaped.epub";
      },
      (value: typeof payload) => {
        value.targetContainment.relativePath = "Author/../../escaped.epub";
      },
    ]) {
      const changed = structuredClone(payload);
      mutate(changed);
      expect(() => parseBookOrganizationRenamePayload(changed)).toThrow();
    }
  });

  it("rejects occupied operations except the exact validated excluded operation", async () => {
    const payload = await renamePayload();
    await insertOperation(payload);
    await expect(read()).rejects.toBeInstanceOf(BookOrganizationConflict);
    expect(
      (await readBookOrganizationBinding(ctx.handle.db, scope(), payload.plan.id)).latest
        .renameCount
    ).toBe(0);
    await expect(
      readBookOrganizationBinding(ctx.handle.db, scope(), "missing-operation")
    ).rejects.toBeInstanceOf(BookOrganizationConflict);
    await ctx.handle.db
      .updateTable("rename_operations")
      .set({ payload: "{}" })
      .where("plan_id", "=", payload.plan.id)
      .execute();
    await expect(
      readBookOrganizationBinding(ctx.handle.db, scope(), payload.plan.id)
    ).rejects.toBeInstanceOf(BookOrganizationConflict);
  });

  it("does not treat a completed SQL operation row as a physical receipt", async () => {
    const payload = await renamePayload();
    await insertOperation(payload, "completed");
    await expect(read()).rejects.toBeInstanceOf(BookOrganizationConflict);
  });

  it("rejects an oversized rename payload before SQL hydration", async () => {
    const payload = await renamePayload();
    await insertOperation(payload, "completed");
    await ctx.handle.db
      .updateTable("rename_operations")
      .set({ payload: "x".repeat(300_000) })
      .where("plan_id", "=", payload.plan.id)
      .execute();
    let oversizedHydrations = 0;
    const bounded = ctx.handle.db.withPlugin({
      transformQuery: ({ node }) => node,
      async transformResult({ result }) {
        for (const row of result.rows)
          for (const value of Object.values(row as Record<string, unknown>))
            if (typeof value === "string" && Buffer.byteLength(value, "utf8") > 262_144)
              oversizedHydrations++;
        return result;
      },
    });
    await expect(readBookOrganizationBinding(bounded, scope())).rejects.toBeInstanceOf(
      BookOrganizationConflict
    );
    expect(oversizedHydrations).toBe(0);
  });

  it("refuses more than 32 completed SQL lineage rows without adopting a prefix", async () => {
    const payload = await renamePayload();
    for (let index = 0; index < 33; index++) {
      const candidate = { ...payload, plan: { ...payload.plan, id: `book-rename-${index}` } };
      await insertOperation(candidate, "completed");
    }
    await expect(read()).rejects.toBeInstanceOf(BookOrganizationConflict);
  });

  it("refuses forked SQL lineage even when one branch has a completed receipt", async () => {
    const fork = await renamePayload("Fork.epub");
    await sqlCompletedLink("First.epub");
    await insertOperation(fork, "completed");
    await expect(read()).rejects.toBeInstanceOf(BookOrganizationConflict);
  });

  it("accepts two linear SQL receipt fixtures and preserves the real original import proof", async () => {
    const original = await read();
    const originalSteps = await ctx.handle.db
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", originalPlanId)
      .orderBy("step_index")
      .execute();
    const first = await sqlCompletedLink("First.epub");
    const afterFirst = await read();
    expect(afterFirst.latest).toMatchObject({
      planId: first.plan.id,
      renameCount: 1,
      path: first.plan.files[0]!.targetPath,
    });
    const second = await sqlCompletedLink("Second.epub");
    const afterSecond = await read();
    expect(afterSecond.original).toEqual(original.original);
    expect(afterSecond.latest).toMatchObject({
      planId: second.plan.id,
      renameCount: 2,
      path: second.plan.files[0]!.targetPath,
    });
    expect(
      await ctx.handle.db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", originalPlanId)
        .orderBy("step_index")
        .execute()
    ).toEqual(originalSteps);
    expect(await readFile(afterSecond.asset.path)).toEqual(bytes);
    await ctx.handle.db
      .updateTable("rename_operations")
      .set({ payload: JSON.stringify({ ...second, previousPlanId: null }) })
      .where("plan_id", "=", second.plan.id)
      .execute();
    await expect(read()).rejects.toBeInstanceOf(BookOrganizationConflict);
  });

  it("allows only the explicit staged path, and ignores naming only after a completed own receipt", async () => {
    const payload = await renamePayload(),
      db = ctx.handle.db;
    await insertOperation(payload);
    const target = payload.plan.files[0]!.targetPath;
    await db
      .updateTable("file_assets")
      .set({ path: target })
      .where("id", "=", fileAssetId)
      .execute();
    await db
      .updateTable("ownership_claims")
      .set({ path: target })
      .where("owner_ref", "=", fileAssetId)
      .execute();
    await expect(
      assertBookOrganizationMetadata(db, payload.source, { excludePlanId: payload.plan.id })
    ).rejects.toBeInstanceOf(BookOrganizationConflict);
    await assertBookOrganizationMetadata(db, payload.source, {
      excludePlanId: payload.plan.id,
      currentPath: target,
    });
    await db
      .insertInto("app_settings")
      .values({ key: "naming.bookFile", value: "{Title} - {Language}", updated_at: nowIso() })
      .execute();
    await expect(
      assertBookOrganizationMetadata(db, payload.source, {
        excludePlanId: payload.plan.id,
        currentPath: target,
        ignoreNaming: true,
      })
    ).rejects.toBeInstanceOf(BookOrganizationConflict);
  });

  it("validates completed receipt recovery before and after the catalog path update", async () => {
    const payload = await renamePayload(),
      db = ctx.handle.db;
    await insertOperation(payload);
    await db
      .insertInto("app_settings")
      .values({
        key: "naming.bookFile",
        value: "{Title} - {Language}",
        updated_at: nowIso(),
      })
      .execute();
    const options = { excludePlanId: payload.plan.id, ignoreNaming: true };
    await expect(
      assertBookOrganizationMetadata(db, payload.source, options)
    ).rejects.toBeInstanceOf(BookOrganizationConflict);
    await sqlCompletedReceipt(payload);
    await db
      .updateTable("rename_operations")
      .set({ status: "metadata_pending" })
      .where("plan_id", "=", payload.plan.id)
      .execute();
    const target = payload.plan.files[0]!.targetPath;
    // Actual source pathname is now gone; the SQL-only check must not try to hash/open it.
    await expect(lstat(payload.source.asset.path)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      assertBookOrganizationMetadata(db, payload.source, { ...options, currentPath: target })
    ).rejects.toBeInstanceOf(BookOrganizationConflict);
    await db.transaction().execute(async (trx) => {
      await lockBookIsbnWrite(trx);
      await assertBookOrganizationMetadata(trx, payload.source, options);
      await trx
        .updateTable("file_assets")
        .set({ path: target })
        .where("id", "=", fileAssetId)
        .execute();
      await trx
        .updateTable("ownership_claims")
        .set({ path: target })
        .where("owner_ref", "=", fileAssetId)
        .execute();
      await assertBookOrganizationMetadata(trx, payload.source, {
        ...options,
        currentPath: target,
      });
    });
    expect(await readFile(target)).toEqual(bytes);
    expect(await readFile(incoming)).toEqual(bytes);
  });
});
