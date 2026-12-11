import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, sql } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import {
  BookRepository,
  getBookWorkSeriesMetadata,
  saveBookWorkSeriesMetadata,
} from "@mediarr/domain";
import { ImportExecutor } from "@mediarr/storage";
import { BookImporter, readBookOrganizationBinding } from "@mediarr/books";
import { JobEngine } from "@mediarr/jobs";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { executeBookOrganization } from "./services/bookOrganization.js";
import { nextMediaAnalysisBatch } from "./services/mediaAnalysisSweep.js";

async function fixture() {
  const ctx = await createSqliteTestDb(),
    db = ctx.handle.db;
  const temporary = await realpath(tmpdir()),
    root = await mkdtemp(path.join(temporary, "mediarr-book-organization-api-"));
  const runtime = createRuntime(db, { dataDir: root, pollMs: 10 });
  const app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: root, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(root, "no-web"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "synthetic-book-organization" },
  });
  const cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
  expect(
    (
      await app.inject({
        method: "PUT",
        url: "/api/v1/operations/observe",
        headers: { cookie },
        payload: { enabled: false },
      })
    ).statusCode
  ).toBe(200);
  const library = runtime.workbench
    .roots()
    .find((entry) => entry.domain === "book" && entry.kind === "library")!.path;
  await mkdir(library, { recursive: true });
  const books = new BookRepository(db),
    authorId = await books.createAuthor({ name: "Original Author" });
  const workId = await books.addWork(authorId, { title: "Original Title" });
  const editionId = await books.addEdition(workId, {
    kind: "ebook",
    isbn: "9780306406157",
    language: "en",
  });
  const source = path.join(root, "Original Author - Original Title.epub"),
    zip = new AdmZip();
  zip.addFile("mimetype", Buffer.from("application/epub+zip"));
  zip.addFile(
    "META-INF/container.xml",
    Buffer.from('<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>')
  );
  zip.addFile(
    "content.opf",
    Buffer.from(
      '<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Original Title</dc:title><dc:creator>Original Author</dc:creator><dc:language>en</dc:language><dc:identifier>9780306406157</dc:identifier></metadata></package>'
    )
  );
  const bytes = zip.toBuffer();
  await writeFile(source, bytes);
  const imported = await new BookImporter(db, {
    libraryRoot: library,
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    preserveSource: false,
    authorizeWrite: testWriteAuthorizer(),
    authorizeMetadata: (trx) =>
      runtime.authorizeDatabaseMutation(trx ?? db, "books.import.fulfill"),
    extractCover: false,
  }).import(source, { editionId, workIdentityId: workId });
  expect(imported.status, imported.reason ?? "").toBe("imported");
  const mapping = await db
    .selectFrom("edition_format_assets")
    .selectAll()
    .where("edition_id", "=", editionId)
    .executeTakeFirstOrThrow();
  const originalPlanId = imported.importPlanId!;
  const base = `/api/v1/books/works/${workId}/editions/${editionId}/files/${mapping.file_asset_id}/organization`;
  const review = () =>
    app.inject({ method: "GET", url: `${base}?format=epub`, headers: { cookie } });
  const apply = (expectedRevision: string) =>
    app.inject({
      method: "POST",
      url: base,
      headers: { cookie },
      payload: { format: "epub", expectedRevision },
    });
  const template = async (value: string) => {
    await db
      .insertInto("app_settings")
      .values({ key: "naming.bookFile", value, updated_at: nowIso() })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value, updated_at: nowIso() }))
      .execute();
  };
  const snapshot = async () => ({
    files: await db.selectFrom("file_assets").selectAll().execute(),
    mappings: await db.selectFrom("edition_format_assets").selectAll().execute(),
    operations: await db.selectFrom("rename_operations").selectAll().execute(),
    jobs: await db.selectFrom("jobs").selectAll().execute(),
    intents: await db.selectFrom("book_import_fulfillments").selectAll().execute(),
    allJournals: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
    allSteps: await db.selectFrom("file_operations").selectAll().orderBy("id").execute(),
    journal: await db
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", originalPlanId)
      .orderBy("step_index")
      .execute(),
  });
  const finish = async (jobId: string, worker = runtime.engine) => {
    await worker.start();
    const deadline = Date.now() + 20_000;
    for (;;) {
      const job = await worker.get(jobId);
      if (job && ["succeeded", "failed", "cancelled"].includes(job.status)) return job;
      if (Date.now() > deadline) throw new Error("Book organization fixture job did not terminate");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  return {
    db,
    app,
    runtime,
    root,
    library,
    workId,
    editionId,
    mapping,
    originalPlanId,
    target: imported.targetPath!,
    bytes,
    base,
    cookie,
    review,
    apply,
    template,
    snapshot,
    finish,
    close: async () => {
      vi.restoreAllMocks();
      await runtime.stop();
      await app.close();
      await ctx.cleanup();
      if (
        path.dirname(root) !== temporary ||
        !path.basename(root).startsWith("mediarr-book-organization-api-") ||
        (await lstat(root)).isSymbolicLink() ||
        (await realpath(root)) !== root
      )
        throw new Error("Unsafe Book organization cleanup");
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function retainedFixture() {
  const f = await fixture();
  try {
    await f.template("Managed {Title}");
    const inspected = await f.review();
    expect(inspected.statusCode, inspected.body).toBe(200);
    await sql`CREATE TRIGGER book_organization_retained_failure BEFORE INSERT ON events
      WHEN NEW.type = 'books.organization.completed' BEGIN SELECT RAISE(ABORT, 'fixture retained organization failure'); END`.execute(
      f.db
    );
    const queued = await f.apply(inspected.json().expectedRevision);
    expect(queued.statusCode, queued.body).toBe(202);
    expect((await f.finish(queued.json().jobId)).status).toBe("failed");
    await f.runtime.engine.stop();
    await sql`DROP TRIGGER book_organization_retained_failure`.execute(f.db);
    const history = await f.app.inject({
      method: "GET",
      url: `${f.base}/operations?format=epub`,
      headers: { cookie: f.cookie },
    });
    expect(history.statusCode, history.body).toBe(200);
    const row = history.json().operations[0];
    expect(row.recoveryAllowed).toBe(true);
    const recover = () =>
      f.app.inject({
        method: "POST",
        url: `${f.base}/${queued.json().planId}/recover`,
        headers: { cookie: f.cookie },
        payload: { format: "epub", expectedRevision: row.expectedRevision },
      });
    return {
      ...f,
      retainedPlanId: queued.json().planId as string,
      originJobId: queued.json().jobId as string,
      recover,
    };
  } catch (error) {
    await f.close();
    throw error;
  }
}

it("refuses same-path organization review after manual series authority changes", async () => {
  const f = await fixture();
  try {
    await f.template("Managed {Title}");
    const review = await f.review();
    expect(review.statusCode, review.body).toBe(200);
    await saveBookWorkSeriesMetadata(
      f.db,
      f.workId,
      (await getBookWorkSeriesMetadata(f.db, f.workId)).revision,
      { seriesName: null, seriesPosition: null },
      async () => undefined
    );
    const before = await f.snapshot();
    expect((await f.apply(review.json().expectedRevision)).statusCode).toBe(409);
    expect(await f.snapshot()).toEqual(before);
    expect(await readFile(f.target)).toEqual(f.bytes);
  } finally {
    await f.close();
  }
});

it("refuses queued organization before bytes move after same-pair manual series authority changes", async () => {
  const f = await fixture();
  try {
    await f.template("Managed {Title}");
    const review = await f.review();
    expect(review.statusCode, review.body).toBe(200);
    const queued = await f.apply(review.json().expectedRevision);
    expect(queued.statusCode, queued.body).toBe(202);
    await saveBookWorkSeriesMetadata(
      f.db,
      f.workId,
      (await getBookWorkSeriesMetadata(f.db, f.workId)).revision,
      { seriesName: null, seriesPosition: null },
      async () => undefined
    );
    expect((await f.finish(queued.json().jobId)).status).toBe("failed");
    expect(await readFile(f.target)).toEqual(f.bytes);
    expect(
      (
        await f.db
          .selectFrom("file_assets")
          .select("path")
          .where("id", "=", f.mapping.file_asset_id)
          .executeTakeFirstOrThrow()
      ).path
    ).toBe(f.target);
    const steps = await f.db
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", queued.json().planId)
      .execute();
    expect(steps.every((step) => step.state === "pending" && step.attempt === 0)).toBe(true);
  } finally {
    await f.close();
  }
});

it("recovers a completed placement despite a later reviewed manual series change without replaying the mover", async () => {
  const f = await retainedFixture();
  try {
    const original = await f.snapshot();
    await saveBookWorkSeriesMetadata(
      f.db,
      f.workId,
      (await getBookWorkSeriesMetadata(f.db, f.workId)).revision,
      { seriesName: "New descriptive series", seriesPosition: 0.5 },
      async () => undefined
    );
    const execute = vi.spyOn(ImportExecutor.prototype, "execute");
    const recovered = await f.recover();
    expect(recovered.statusCode, recovered.body).toBe(202);
    expect((await f.finish(recovered.json().jobId)).status).toBe("succeeded");
    expect(execute).not.toHaveBeenCalled();
    expect((await f.snapshot()).journal).toEqual(original.journal);
  } finally {
    await f.close();
  }
});

it("reviews one existing pinned ebook against current naming without writing or exposing host paths", async () => {
  const f = await fixture();
  try {
    await f.template("Managed {Title}");
    expect(
      (
        await readBookOrganizationBinding(f.db, {
          workIdentityId: f.workId,
          editionId: f.editionId,
          fileAssetId: f.mapping.file_asset_id,
          format: "epub",
          libraryRoot: f.library,
        })
      ).original.planId
    ).toBe(f.originalPlanId);
    const before = await f.snapshot(),
      response = await f.review();
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      workIdentityId: f.workId,
      editionId: f.editionId,
      fileAssetId: f.mapping.file_asset_id,
      format: "epub",
      status: "ready",
      expectedRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
      sourceRelativePath: path.relative(f.library, f.target).split(path.sep).join("/"),
      targetRelativePath: "Original Author/Managed Original Title.epub",
    });
    expect(response.body).not.toContain(f.root);
    expect(await f.snapshot()).toEqual(before);
    expect(await readFile(f.target)).toEqual(f.bytes);
  } finally {
    await f.close();
  }
});

it("reports an already organized file as unchanged without registering work", async () => {
  const f = await fixture();
  try {
    await f.db.updateTable("file_assets").set({ media_info: JSON.stringify({ documentFacts: { version: 1 }, retained: "no-op analysis" }) }).where("id", "=", f.mapping.file_asset_id).execute();
    const before = await f.snapshot(),
      response = await f.review();
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ status: "unchanged", expectedRevision: null });
    expect(await f.snapshot()).toEqual(before);
  } finally {
    await f.close();
  }
});

it("moves the exact original object while preserving FileAsset, mapping and original import receipts", async () => {
  const f = await fixture();
  try {
    await f.db.updateTable("file_assets").set({ media_info: JSON.stringify({ documentFacts: { version: 1 }, retained: "prior path analysis" }) }).where("id", "=", f.mapping.file_asset_id).execute();
    await f.template("Managed {Title}");
    const before = await f.snapshot(),
      response = await f.review();
    expect(response.statusCode, response.body).toBe(200);
    const queued = await f.apply(response.json().expectedRevision);
    expect(queued.statusCode, queued.body).toBe(202);
    const ack = queued.json();
    const completed = await f.finish(ack.jobId);
    const diagnostic =
      completed.status === "succeeded"
        ? ""
        : JSON.stringify({
            error: completed.error,
            steps: await f.db
              .selectFrom("file_operations")
              .select(["kind", "state", "error"])
              .where("plan_id", "=", ack.planId)
              .execute(),
          });
    expect(completed.status, diagnostic).toBe("succeeded");
    const after = await f.snapshot();
    expect(after.files).toHaveLength(1);
    expect(after.files[0]).toMatchObject({
      id: before.files[0]!.id,
      device_id: before.files[0]!.device_id,
      inode: before.files[0]!.inode,
      path: path.join(f.library, "Original Author", "Managed Original Title.epub"),
      media_info: null,
    });
    expect(await nextMediaAnalysisBatch(f.db, 10)).toEqual([{ id: f.mapping.file_asset_id, path: after.files[0]!.path }]);
    expect(after.mappings).toEqual(before.mappings);
    expect(after.intents).toEqual(before.intents);
    expect(after.journal).toEqual(before.journal);
    expect(after.operations).toHaveLength(1);
    expect(after.operations[0]).toMatchObject({ status: "completed", active_file_asset_id: null });
    expect(await readFile(after.files[0]!.path)).toEqual(f.bytes);
    await expect(lstat(f.target)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await f.review()).json()).toMatchObject({ status: "unchanged" });
  } finally {
    await f.close();
  }
});

it.each(["operation", "job"] as const)(
  "rolls back a valid replacement %s actor introduced by the queued audit",
  async (kind) => {
    const f = await fixture();
    try {
      const actor = await f.db
        .selectFrom("users")
        .selectAll()
        .where("username", "=", "admin")
        .executeTakeFirstOrThrow();
      const replacement = randomUUID();
      await f.db
        .insertInto("users")
        .values({ ...actor, id: replacement, username: "replacement-admin" })
        .execute();
      await f.template("Managed {Title}");
      const inspected = await f.review();
      expect(inspected.statusCode, inspected.body).toBe(200);
      const before = await f.snapshot();
      const mutation =
        kind === "operation"
          ? `UPDATE rename_operations SET actor_id = '${replacement}' WHERE resource_ref = 'book-edition:${f.editionId}'`
          : `UPDATE jobs SET payload = json_set(payload, '$.actorId', '${replacement}') WHERE id = NEW.job_id`;
      await sql
        .raw(
          `CREATE TRIGGER book_organization_actor_drift AFTER INSERT ON events
      WHEN NEW.type = 'books.organization.queued' BEGIN ${mutation}; END`
        )
        .execute(f.db);
      const refused = await f.apply(inspected.json().expectedRevision);
      expect(refused.statusCode, refused.body).toBe(409);
      expect(await f.snapshot()).toEqual(before);
      expect(
        await f.db
          .selectFrom("events")
          .select("id")
          .where("type", "=", "books.organization.queued")
          .execute()
      ).toEqual([]);
      expect(await readFile(f.target)).toEqual(f.bytes);
    } finally {
      await f.close();
    }
  }
);

it("refuses a same-byte replacement object introduced during its final registration grant", async () => {
  const f = await fixture();
  try {
    await f.template("Managed {Title}");
    const inspected = await f.review();
    expect(inspected.statusCode, inspected.body).toBe(200);
    const before = await f.snapshot(),
      inode = (await lstat(f.target, { bigint: true })).ino;
    const authorize = f.runtime.authorizeDatabaseMutation;
    let grants = 0,
      replaced = false;
    vi.spyOn(f.runtime, "authorizeDatabaseMutation").mockImplementation(async (trx, op) => {
      const grant = await authorize(trx, op);
      if (trx.isTransaction && ++grants === 2) {
        await rename(f.target, path.join(f.root, "original-reviewed.epub"));
        await writeFile(f.target, f.bytes);
        replaced = true;
      }
      return grant;
    });
    const refused = await f.apply(inspected.json().expectedRevision);
    expect(replaced).toBe(true);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(await f.snapshot()).toEqual(before);
    expect((await lstat(f.target, { bigint: true })).ino).not.toBe(inode);
    expect(await readFile(f.target)).toEqual(f.bytes);
  } finally {
    await f.close();
  }
});

it("refuses a replacement valid administrator substituted into the queued payload before claim", async () => {
  const f = await fixture();
  try {
    await f.template("Managed {Title}");
    const review = await f.review();
    expect(review.statusCode, review.body).toBe(200);
    const queued = await f.apply(review.json().expectedRevision);
    expect(queued.statusCode, queued.body).toBe(202);
    const actor = await f.db
      .selectFrom("users")
      .selectAll()
      .where("username", "=", "admin")
      .executeTakeFirstOrThrow();
    const replacement = randomUUID();
    await f.db
      .insertInto("users")
      .values({ ...actor, id: replacement, username: "replacement-admin" })
      .execute();
    const job = await f.runtime.engine.get(queued.json().jobId);
    await f.db
      .updateTable("jobs")
      .set({ payload: JSON.stringify({ ...JSON.parse(job!.payload), actorId: replacement }) })
      .where("id", "=", job!.id)
      .execute();
    await f.db
      .updateTable("users")
      .set({ disabled_at: nowIso() })
      .where("id", "=", actor.id)
      .execute();
    const finished = await f.finish(job!.id);
    expect(finished.status).toBe("failed");
    expect(finished.error).toMatch(/original.*actor|administrator|authority/i);
    expect(await readFile(f.target)).toEqual(f.bytes);
    expect((await f.snapshot()).operations[0]!.status).toBe("planned");
  } finally {
    await f.close();
  }
});

it("refuses an oversized stored runtime mode instead of interpreting it as absent", async () => {
  const f = await fixture();
  try {
    await f.template("Managed {Title}");
    const inspected = await f.review();
    expect(inspected.statusCode, inspected.body).toBe(200);
    await f.db
      .insertInto("app_settings")
      .values({ key: "runtime.mode", value: "x".repeat(33), updated_at: nowIso() })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: "x".repeat(33) }))
      .execute();
    const before = await f.snapshot(),
      response = await f.apply(inspected.json().expectedRevision);
    expect(response.statusCode, response.body).toBe(403);
    expect(await f.snapshot()).toEqual(before);
    expect(await readFile(f.target)).toEqual(f.bytes);
  } finally {
    await f.close();
  }
});

it.each(["cancelled", "suppressed"] as const)(
  "explicitly retires an untouched intent after its original job is %s and allows a fresh review",
  async (state) => {
    const f = await fixture();
    try {
      await f.template("Managed {Title}");
      const inspected = await f.review();
      expect(inspected.statusCode, inspected.body).toBe(200);
      const queued = await f.apply(inspected.json().expectedRevision);
      expect(queued.statusCode, queued.body).toBe(202);
      const ack = queued.json();
      if (state === "cancelled") await f.runtime.engine.requestCancel(ack.jobId);
      else {
        expect(
          (
            await f.app.inject({
              method: "PUT",
              url: "/api/v1/operations/observe",
              headers: { cookie: f.cookie },
              payload: { enabled: true },
            })
          ).statusCode
        ).toBe(200);
        expect((await f.finish(ack.jobId)).status).toBe("succeeded");
        await f.runtime.engine.stop();
        expect(
          (
            await f.app.inject({
              method: "PUT",
              url: "/api/v1/operations/observe",
              headers: { cookie: f.cookie },
              payload: { enabled: false },
            })
          ).statusCode
        ).toBe(200);
      }
      const history = await f.app.inject({
        method: "GET",
        url: `${f.base}/operations?format=epub`,
        headers: { cookie: f.cookie },
      });
      expect(history.statusCode, history.body).toBe(200);
      const row = history.json().operations[0];
      expect(row).toMatchObject({
        planId: ack.planId,
        cancellationAllowed: true,
        recoveryAllowed: false,
      });
      const retired = await f.app.inject({
        method: "POST",
        url: `${f.base}/${ack.planId}/cancel`,
        headers: { cookie: f.cookie },
        payload: { format: "epub", expectedRevision: row.expectedRevision },
      });
      expect(retired.statusCode, retired.body).toBe(200);
      expect((await f.snapshot()).operations[0]).toMatchObject({
        status: "cancelled",
        active_file_asset_id: null,
      });
      expect(await readFile(f.target)).toEqual(f.bytes);
      const fresh = await f.review();
      expect(fresh.statusCode, fresh.body).toBe(200);
      expect(fresh.json()).toMatchObject({ status: "ready" });
      expect(fresh.json().expectedRevision).not.toBe(inspected.json().expectedRevision);
      const retry = await f.apply(fresh.json().expectedRevision);
      expect(retry.statusCode, retry.body).toBe(202);
      expect(retry.json().planId).not.toBe(ack.planId);
      expect((await f.finish(retry.json().jobId)).status).toBe("succeeded");
    } finally {
      await f.close();
    }
  }
);

it.each(["journal destination", "source timestamp"] as const)(
  "refuses %s drift during the worker grant before moving any bytes",
  async (kind) => {
    const f = await fixture();
    const worker = new JobEngine(f.db, { governor: f.runtime.governor, pollMs: 10 });
    try {
      await f.template("Managed {Title}");
      const inspected = await f.review();
      expect(inspected.statusCode, inspected.body).toBe(200);
      const queued = await f.apply(inspected.json().expectedRevision);
      expect(queued.statusCode, queued.body).toBe(202);
      const ack = queued.json(),
        outside = path.join(f.root, "outside-escaped.epub");
      const authorize = f.runtime.authorizeDatabaseMutation;
      let mutated = false;
      worker.registerHandler("books.organize", (ctx) =>
        executeBookOrganization(
          f.db,
          {
            ...f.runtime,
            authorizeDatabaseMutation: async (trx, op) => {
              const grant = await authorize(trx, op);
              if (trx.isTransaction && !mutated) {
                if (kind === "journal destination")
                  await trx
                    .updateTable("file_operations")
                    .set({ target_path: outside })
                    .where("plan_id", "=", ack.planId)
                    .where("kind", "=", "place")
                    .execute();
                else await writeFile(f.target, f.bytes);
                mutated = true;
              }
              return grant;
            },
          },
          ctx
        )
      );
      const completed = await f.finish(ack.jobId, worker);
      expect(mutated).toBe(true);
      expect.soft(completed.status).toBe("failed");
      expect.soft(await lstat(outside).catch(() => null)).toBeNull();
      expect.soft(await lstat(f.target).catch(() => null)).not.toBeNull();
      expect((await f.snapshot()).files[0]!.path).toBe(f.target);
    } finally {
      await worker.stop();
      await f.close();
    }
  }
);

it.each(["mapping", "bytes"] as const)(
  "re-proves the exact completed asset on durable replay after %s drift",
  async (kind) => {
    const f = await fixture();
    try {
      await f.template("Managed {Title}");
      const inspected = await f.review();
      expect(inspected.statusCode, inspected.body).toBe(200);
      const queued = await f.apply(inspected.json().expectedRevision);
      expect(queued.statusCode, queued.body).toBe(202);
      const id = queued.json().jobId;
      expect((await f.finish(id)).status).toBe("succeeded");
      await f.runtime.engine.stop();
      const asset = (await f.snapshot()).files[0]!;
      if (kind === "mapping")
        await f.db
          .updateTable("edition_format_assets")
          .set({ format: "pdf" })
          .where("file_asset_id", "=", asset.id)
          .execute();
      else await writeFile(asset.path, Buffer.alloc(f.bytes.length, 120));
      const before = await f.snapshot();
      // Model a durable redelivery on the same real job, not a caller-invented JobContext.
      await f.db
        .updateTable("jobs")
        .set({
          status: "queued",
          attempt: 0,
          finished_at: null,
          started_at: null,
          lease_expires_at: null,
          worker_id: null,
          run_at: nowIso(),
          error: null,
          result: null,
        })
        .where("id", "=", id)
        .execute();
      expect((await f.finish(id)).status).toBe("failed");
      const after = await f.snapshot();
      expect(after.files).toEqual(before.files);
      expect(after.mappings).toEqual(before.mappings);
      expect(after.intents).toEqual(before.intents);
      expect(after.journal).toEqual(before.journal);
      expect(after.operations).toEqual(before.operations);
    } finally {
      await f.close();
    }
  }
);

it("rolls back attachment when the completion write substitutes the original format mapping", async () => {
  const f = await fixture();
  try {
    await f.template("Managed {Title}");
    const inspected = await f.review();
    expect(inspected.statusCode, inspected.body).toBe(200);
    const before = await f.snapshot();
    await sql`CREATE TRIGGER book_organization_final_mapping_drift AFTER UPDATE OF status ON rename_operations
      WHEN NEW.status = 'completed' AND OLD.status != 'completed'
      BEGIN UPDATE edition_format_assets SET format = 'pdf' WHERE file_asset_id = NEW.file_asset_id; END`.execute(
      f.db
    );
    const queued = await f.apply(inspected.json().expectedRevision);
    expect(queued.statusCode, queued.body).toBe(202);
    expect((await f.finish(queued.json().jobId)).status).toBe("failed");
    const after = await f.snapshot();
    expect(after.files).toEqual(before.files);
    expect(after.mappings).toEqual(before.mappings);
    expect(after.intents).toEqual(before.intents);
    expect(after.journal).toEqual(before.journal);
    expect(after.operations[0]!.status).toBe("executing");
    expect(
      (
        await f.db
          .selectFrom("import_plans")
          .select("status")
          .where("id", "=", queued.json().planId)
          .executeTakeFirstOrThrow()
      ).status
    ).toBe("completed");
    await expect(lstat(f.target)).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      await readFile(path.join(f.library, "Original Author", "Managed Original Title.epub"))
    ).toEqual(f.bytes);
  } finally {
    await f.close();
  }
});

it("recovers an actually moved source-absent file from its original receipt despite later naming changes", async () => {
  const f = await fixture();
  try {
    await f.template("Managed {Title}");
    const inspected = await f.review();
    expect(inspected.statusCode, inspected.body).toBe(200);
    await sql`CREATE TRIGGER book_organization_attachment_failure BEFORE INSERT ON events
      WHEN NEW.type = 'books.organization.completed' BEGIN SELECT RAISE(ABORT, 'fixture Book organization attachment failure'); END`.execute(
      f.db
    );
    const queued = await f.apply(inspected.json().expectedRevision);
    expect(queued.statusCode, queued.body).toBe(202);
    expect((await f.finish(queued.json().jobId)).status).toBe("failed");
    await f.runtime.engine.stop();
    await sql`DROP TRIGGER book_organization_attachment_failure`.execute(f.db);
    const fileJournal = await f.db
      .selectFrom("file_operations")
      .selectAll()
      .where("plan_id", "=", queued.json().planId)
      .orderBy("step_index")
      .execute();
    expect(fileJournal.every((step) => step.state === "done")).toBe(true);
    await expect(lstat(f.target)).rejects.toMatchObject({ code: "ENOENT" });
    await f.template("Later {Title}");
    await f.db
      .updateTable("works")
      .set({ title: "Later descriptive title" })
      .where("identity_id", "=", f.workId)
      .execute();
    const history = await f.app.inject({
      method: "GET",
      url: `${f.base}/operations?format=epub`,
      headers: { cookie: f.cookie },
    });
    expect(history.statusCode, history.body).toBe(200);
    const row = history.json().operations[0];
    expect(row).toMatchObject({
      status: "metadata_pending",
      recoveryAllowed: true,
      cancellationAllowed: false,
    });
    const execute = vi.spyOn(
      (await import("@mediarr/storage")).ImportExecutor.prototype,
      "execute"
    );
    const recover = await f.app.inject({
      method: "POST",
      url: `${f.base}/${queued.json().planId}/recover`,
      headers: { cookie: f.cookie },
      payload: { format: "epub", expectedRevision: row.expectedRevision },
    });
    expect(recover.statusCode, recover.body).toBe(202);
    const finished = await f.finish(recover.json().jobId);
    expect(finished.status, finished.error ?? "").toBe("succeeded");
    expect(execute).not.toHaveBeenCalled();
    expect(
      await f.db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", queued.json().planId)
        .orderBy("step_index")
        .execute()
    ).toEqual(fileJournal);
    const after = await f.snapshot(),
      destination = path.join(f.library, "Original Author", "Managed Original Title.epub");
    expect(after.files).toHaveLength(1);
    expect(after.files[0]).toMatchObject({ id: f.mapping.file_asset_id, path: destination });
    expect(after.mappings).toEqual([f.mapping]);
    expect(after.operations[0]).toMatchObject({ status: "completed", active_file_asset_id: null });
    expect(await readFile(destination)).toEqual(f.bytes);
  } finally {
    await f.close();
  }
});

it.each(["session", "observe"] as const)(
  "rolls back journal, operation and job admission when queued audit changes %s",
  async (kind) => {
    const f = await fixture();
    try {
      await f.template("Managed {Title}");
      const inspected = await f.review();
      expect(inspected.statusCode, inspected.body).toBe(200);
      const before = await f.snapshot();
      if (kind === "session")
        await sql`CREATE TRIGGER book_organization_session_revoked AFTER INSERT ON events
      WHEN NEW.type = 'books.organization.queued' BEGIN DELETE FROM sessions; END`.execute(f.db);
      else
        await sql`CREATE TRIGGER book_organization_observe_enabled AFTER INSERT ON events
      WHEN NEW.type = 'books.organization.queued' BEGIN UPDATE app_settings SET value = '1' WHERE key = 'runtime.denyAllSideEffects'; END`.execute(
          f.db
        );
      const refused = await f.apply(inspected.json().expectedRevision);
      expect(refused.statusCode, refused.body).toBe(403);
      expect(await f.snapshot()).toEqual(before);
      expect(await readFile(f.target)).toEqual(f.bytes);
    } finally {
      await f.close();
    }
  }
);

it.each(["finished timestamp", "missing start"] as const)(
  "refuses inconsistent step %s before the native move",
  async (kind) => {
    const f = await fixture(),
      worker = new JobEngine(f.db, { governor: f.runtime.governor, pollMs: 10 });
    try {
      await f.template("Managed {Title}");
      const inspected = await f.review();
      expect(inspected.statusCode, inspected.body).toBe(200);
      const queued = await f.apply(inspected.json().expectedRevision);
      expect(queued.statusCode, queued.body).toBe(202);
      let mutated = false,
        sourcePresentAtMutation = false;
      const authorize = f.runtime.authorizeDatabaseMutation;
      worker.registerHandler("books.organize", (ctx) =>
        executeBookOrganization(
          f.db,
          {
            ...f.runtime,
            authorizeDatabaseMutation: async (trx, op) => {
              const grant = await authorize(trx, op);
              const step = await trx
                .selectFrom("file_operations")
                .select(["id", "state", "started_at"])
                .where("plan_id", "=", queued.json().planId)
                .where("kind", "=", "place")
                .executeTakeFirstOrThrow();
              if (
                !mutated &&
                (kind === "finished timestamp"
                  ? trx.isTransaction
                  : step.state === "in_progress" && step.started_at)
              ) {
                sourcePresentAtMutation = await lstat(f.target).then(
                  () => true,
                  () => false
                );
                await trx
                  .updateTable("file_operations")
                  .set(
                    kind === "finished timestamp" ? { finished_at: nowIso() } : { started_at: null }
                  )
                  .where("id", "=", step.id)
                  .execute();
                mutated = true;
              }
              return grant;
            },
          },
          ctx
        )
      );
      const completed = await f.finish(queued.json().jobId, worker);
      expect(mutated).toBe(true);
      expect(sourcePresentAtMutation).toBe(true);
      expect(completed.status).toBe("failed");
      expect.soft(await lstat(f.target).catch(() => null)).not.toBeNull();
      expect
        .soft(
          await lstat(path.join(f.library, "Original Author", "Managed Original Title.epub")).catch(
            () => null
          )
        )
        .toBeNull();
    } finally {
      await worker.stop();
      await f.close();
    }
  }
);

it.each(["payload", "resource"] as const)(
  "rolls back recovery registration when its audit changes original job %s",
  async (kind) => {
    const f = await retainedFixture();
    try {
      const before = await f.snapshot();
      const mutation =
        kind === "payload"
          ? `payload = json_set(payload, '$.actorId', '${randomUUID()}')`
          : `resource_ref = 'book-edition:${randomUUID()}'`;
      await sql
        .raw(
          `CREATE TRIGGER book_organization_origin_drift AFTER INSERT ON events WHEN NEW.type = 'books.organization.recovery.queued'
      BEGIN UPDATE jobs SET ${mutation} WHERE id = '${f.originJobId}'; END`
        )
        .execute(f.db);
      const response = await f.recover();
      expect(response.statusCode, response.body).toBe(409);
      expect(await f.snapshot()).toEqual(before);
    } finally {
      await f.close();
    }
  }
);

it.each(["payload", "resource"] as const)(
  "refuses metadata attachment when original job %s changes after recovery was queued",
  async (kind) => {
    const f = await retainedFixture();
    try {
      const queued = await f.recover();
      expect(queued.statusCode, queued.body).toBe(202);
      const origin = await f.runtime.engine.get(f.originJobId);
      await f.db
        .updateTable("jobs")
        .set(
          kind === "payload"
            ? { payload: JSON.stringify({ ...JSON.parse(origin!.payload), actorId: randomUUID() }) }
            : { resource_ref: `book-edition:${randomUUID()}` }
        )
        .where("id", "=", f.originJobId)
        .execute();
      const before = await f.snapshot(),
        completed = await f.finish(queued.json().jobId);
      expect(completed.status).toBe("failed");
      const after = await f.snapshot();
      expect(after.files).toEqual(before.files);
      expect(after.mappings).toEqual(before.mappings);
      expect(after.operations).toEqual(before.operations);
      expect(after.allJournals).toEqual(before.allJournals);
      expect(after.allSteps).toEqual(before.allSteps);
    } finally {
      await f.close();
    }
  }
);

it.skipIf(process.platform !== "linux")(
  "organizes into a newly created reviewed Book folder on native Linux",
  async () => {
    const f = await fixture();
    try {
      await f.template("Managed {Title}");
      await f.db
        .insertInto("app_settings")
        .values({ key: "naming.authorFolder", value: "Managed {Author}", updated_at: nowIso() })
        .onConflict((oc) => oc.column("key").doUpdateSet({ value: "Managed {Author}" }))
        .execute();
      const inspected = await f.review();
      expect(inspected.statusCode, inspected.body).toBe(200);
      expect(inspected.json()).toMatchObject({ status: "ready", canApply: true });
      const queued = await f.apply(inspected.json().expectedRevision);
      expect(queued.statusCode, queued.body).toBe(202);
      const job = await f.finish(queued.json().jobId);
      expect(job.status, job.error ?? "").toBe("succeeded");
      const asset = (await f.snapshot()).files[0]!;
      expect(asset).toMatchObject({
        id: f.mapping.file_asset_id,
        path: path.join(f.library, "Managed Original Author", "Managed Original Title.epub"),
      });
      expect(await readFile(asset.path)).toEqual(f.bytes);
    } finally {
      await f.close();
    }
  }
);

it.skipIf(process.platform === "linux")(
  "keeps missing-folder creation review-only on unsupported native platforms",
  async () => {
    const f = await fixture();
    try {
      await f.template("Managed {Title}");
      await f.db
        .insertInto("app_settings")
        .values({ key: "naming.authorFolder", value: "Managed {Author}", updated_at: nowIso() })
        .onConflict((oc) => oc.column("key").doUpdateSet({ value: "Managed {Author}" }))
        .execute();
      const before = await f.snapshot(),
        inspected = await f.review();
      expect(inspected.statusCode, inspected.body).toBe(200);
      expect(inspected.json()).toMatchObject({
        status: "review_required",
        canApply: false,
        expectedRevision: null,
        reason: expect.stringMatching(/requires Linux/),
      });
      expect(await f.snapshot()).toEqual(before);
      expect(await readFile(f.target)).toEqual(f.bytes);
    } finally {
      await f.close();
    }
  }
);

it("retires a stopped admitted execution when its exact journal proves no file operation ever began", async () => {
  const f = await fixture(),
    worker = new JobEngine(f.db, { governor: f.runtime.governor, pollMs: 10 });
  try {
    await f.template("Managed {Title}");
    const inspected = await f.review();
    expect(inspected.statusCode, inspected.body).toBe(200);
    const queued = await f.apply(inspected.json().expectedRevision);
    expect(queued.statusCode, queued.body).toBe(202);
    const planId = queued.json().planId,
      authorize = f.runtime.authorizeDatabaseMutation;
    let denied = false;
    worker.registerHandler("books.organize", (ctx) =>
      executeBookOrganization(
        f.db,
        {
          ...f.runtime,
          authorizeDatabaseMutation: async (trx, op) => {
            const grant = await authorize(trx, op);
            const row = await trx
              .selectFrom("rename_operations")
              .select("status")
              .where("plan_id", "=", planId)
              .executeTakeFirstOrThrow();
            if (!trx.isTransaction && row.status === "executing" && !denied) {
              denied = true;
              return null;
            }
            return grant;
          },
        },
        ctx
      )
    );
    expect((await f.finish(queued.json().jobId, worker)).status).toBe("failed");
    expect(denied).toBe(true);
    expect((await f.snapshot()).operations[0]!.status).toBe("executing");
    const history = await f.app.inject({
      method: "GET",
      url: `${f.base}/operations?format=epub`,
      headers: { cookie: f.cookie },
    });
    expect(history.statusCode, history.body).toBe(200);
    const row = history.json().operations[0];
    expect(row).toMatchObject({ cancellationAllowed: true, recoveryAllowed: false });
    const retired = await f.app.inject({
      method: "POST",
      url: `${f.base}/${planId}/cancel`,
      headers: { cookie: f.cookie },
      payload: { format: "epub", expectedRevision: row.expectedRevision },
    });
    expect(retired.statusCode, retired.body).toBe(200);
    expect((await f.snapshot()).operations[0]).toMatchObject({
      status: "cancelled",
      active_file_asset_id: null,
    });
    expect(await readFile(f.target)).toEqual(f.bytes);
    expect((await f.review()).json()).toMatchObject({ status: "ready" });
  } finally {
    await worker.stop();
    await f.close();
  }
});

it.each(["malformed", "oversized"] as const)(
  "returns a review conflict for %s retained placement proof without registering recovery",
  async (kind) => {
    const f = await retainedFixture();
    try {
      await f.db
        .updateTable("file_operations")
        .set({ expected: kind === "malformed" ? "{" : "x".repeat(100_000) })
        .where("plan_id", "=", f.retainedPlanId)
        .where("kind", "=", "place")
        .execute();
      const before = await f.snapshot(),
        response = await f.recover();
      expect(response.statusCode, response.body).toBe(409);
      expect(response.body).not.toContain(f.root);
      expect(await f.snapshot()).toEqual(before);
    } finally {
      await f.close();
    }
  }
);
