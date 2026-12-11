import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, sql } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { BookImporter } from "@mediarr/books";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { ImportExecutor } from "@mediarr/storage";
import { JobEngine } from "@mediarr/jobs";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { executeBookImportRecovery, listBookImportRecoveries } from "./services/bookImportRecovery.js";

async function fixture(withProvenance = false) {
  const ctx = await createSqliteTestDb(), db = ctx.handle.db;
  const temp = await realpath(tmpdir()), root = await mkdtemp(path.join(temp, "mediarr-book-recovery-api-"));
  const runtime = createRuntime(db, { dataDir: root, pollMs: 10 });
  const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: root, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle, runtime, webDistDir: path.join(root, "no-web") });
  await app.ready();
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  expect((await app.inject({ method: "PUT", url: "/api/v1/operations/observe", headers: { cookie }, payload: { enabled: false } })).statusCode).toBe(200);
  const actor = await db.selectFrom("users").select("id").where("username", "=", "admin").executeTakeFirstOrThrow();
  const library = runtime.workbench.roots().find((entry) => entry.domain === "book" && entry.kind === "library")!.path;
  await mkdir(library, { recursive: true });
  const books = new BookRepository(db), author = await books.createAuthor({ name: "Author" });
  const workId = await books.addWork(author, { title: "Title" });
  const editionId = await books.addEdition(workId, { kind: "ebook", isbn: "9780306406157", language: "en" });
  const source = path.join(root, "Author - Title.epub"), zip = new AdmZip();
  zip.addFile("mimetype", Buffer.from("application/epub+zip"));
  zip.addFile("META-INF/container.xml", Buffer.from('<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>'));
  zip.addFile("content.opf", Buffer.from('<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Title</dc:title><dc:creator>Author</dc:creator><dc:language>en</dc:language><dc:identifier>9780306406157</dc:identifier></metadata></package>'));
  const original = zip.toBuffer();
  await writeFile(source, original);
  const grabId = withProvenance ? randomUUID() : null;
  let originJobId: string | null = null;
  if (grabId) {
    const now = nowIso();
    await db.insertInto("grabs").values({
      id: grabId, release_title: "Synthetic retained Book", resource_ref: `book-edition:${editionId}`,
      indexer_id: null, download_client_id: null, external_client_job_id: null,
      status: "completed", grabbed_at: now, completed_at: now, import_plan_id: null,
      correlation_id: randomUUID(), stall_strikes: null, last_progress: null,
      last_progress_at: null, failure_reason: null, output_path: source,
      representation_slot: "epub", representation_slot_id: null,
      representation_slot_key: "epub", idempotency_key: null,
    }).execute();
    originJobId = await runtime.engine.enqueue("import.grab", { grabId }, { resourceRef: `grab:${grabId}`, maxAttempts: 1 });
    await db.updateTable("jobs").set({ status: "failed", finished_at: now })
      .where("id", "=", originJobId).execute();
  }
  await sql`CREATE TRIGGER recovery_fixture_failure BEFORE INSERT ON events WHEN NEW.type = 'books.import.fulfilled'
    BEGIN SELECT RAISE(ABORT, 'fixture retained Book attachment failure'); END`.execute(db);
  const result = await new BookImporter(db, { libraryRoot: library,
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true }, preserveSource: false,
    authorizeWrite: testWriteAuthorizer(), authorizeMetadata: (trx) => runtime.authorizeDatabaseMutation(trx ?? db, "books.import.fulfill"),
    extractCover: false }).import(source, { editionId, workIdentityId: workId,
      ...(grabId && originJobId ? { provenance: { kind: "grab" as const, grabId, jobId: originJobId,
        resourceRef: `book-edition:${editionId}` } } : {}),
    });
  expect(result.status, result.reason ?? "").toBe("failed");
  expect(result.reason).toMatch(/attachment failure/);
  expect(result.importPlanId).toBeTruthy();
  await sql`DROP TRIGGER recovery_fixture_failure`.execute(db);
  const planId = result.importPlanId!;
  const base = `/api/v1/books/works/${workId}/editions/${editionId}/import-fulfillments`;
  const read = () => app.inject({ method: "GET", url: base, headers: { cookie } });
  const recover = (payload: unknown, plan = planId, url = base) => app.inject({ method: "POST", url: `${url}/${plan}/recover`,
    headers: { cookie, "content-type": "application/json" }, payload: JSON.stringify(payload) });
  const snapshot = async () => ({
    files: await db.selectFrom("file_assets").selectAll().execute(),
    mappings: await db.selectFrom("edition_format_assets").selectAll().execute(),
    intents: await db.selectFrom("book_import_fulfillments").selectAll().execute(),
    jobs: await db.selectFrom("jobs").selectAll().execute(),
  });
  const finish = async (id: string, worker = runtime.engine) => {
    await worker.start();
    const deadline = Date.now() + 15_000;
    for (;;) {
      const job = await worker.get(id);
      if (job && ["succeeded", "failed", "cancelled"].includes(job.status)) return job;
      if (Date.now() >= deadline) throw new Error("Fixture Book recovery job did not terminate");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  return { db, runtime, app, actor, cookie, base, root, editionId, workId, planId, grabId, originJobId, read, recover, snapshot, finish,
    target: result.targetPath!, original, close: async () => {
      vi.restoreAllMocks(); await runtime.stop(); await app.close(); await ctx.cleanup();
      if (path.dirname(root) !== temp || !path.basename(root).startsWith("mediarr-book-recovery-api-") ||
          (await lstat(root)).isSymbolicLink() || await realpath(root) !== root) throw new Error("Unsafe Book recovery cleanup");
      await rm(root, { recursive: true, force: true });
    } };
}

it.each(["author", "title", "year"] as const)("refuses canonical %s edits through the signed API while an actual placed import awaits recovery", async (field) => {
  const f = await fixture();
  try {
    const author = await f.db.selectFrom("works").select("author_identity_id")
      .where("identity_id", "=", f.workId).executeTakeFirstOrThrow();
    const endpoint = field === "author" ? `/api/v1/books/authors/${author.author_identity_id}/metadata`
      : `/api/v1/library/book/${f.workId}/metadata`;
    const review = await f.app.inject({ method: "GET", url: endpoint, headers: { cookie: f.cookie } });
    expect(review.statusCode, review.body).toBe(200);
    const before = await f.snapshot();
    const metadataBefore = await f.db.selectFrom("metadata_fields").selectAll().orderBy("identity_id").orderBy("field").execute();
    const journal = await f.db.selectFrom("file_operations").selectAll().orderBy("step_index").execute();
    const object = await lstat(f.target, { bigint: true });
    const refused = await f.app.inject({ method: "PUT", url: endpoint, headers: { cookie: f.cookie },
      payload: { expectedRevision: review.json().revision,
        changes: field === "author" ? { name: "Changed Author" } : field === "title" ? { title: "Changed Title" } : { year: 2001 } } });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.body).not.toContain(f.root);
    expect(await f.snapshot()).toEqual(before);
    expect(await f.db.selectFrom("metadata_fields").selectAll().orderBy("identity_id").orderBy("field").execute()).toEqual(metadataBefore);
    expect((await f.app.inject({ method: "GET", url: endpoint, headers: { cookie: f.cookie } })).json())
      .toEqual(review.json());
    const mover = vi.spyOn(ImportExecutor.prototype, "execute");
    const expectedRevision = (await f.read()).json().imports[0].reviewRevision;
    const ack = await f.recover({ expectedRevision });
    expect(ack.statusCode, ack.body).toBe(202);
    expect((await f.finish(ack.json().jobId)).status).toBe("succeeded");
    expect(mover).not.toHaveBeenCalled();
    expect(await readFile(f.target)).toEqual(f.original);
    const after = await lstat(f.target, { bigint: true });
    expect([after.dev, after.ino, after.size]).toEqual([object.dev, object.ino, object.size]);
    expect(await f.db.selectFrom("file_operations").selectAll().orderBy("step_index").execute()).toEqual(journal);
    expect((await f.snapshot()).intents[0]!.payload).toBe(before.intents[0]!.payload);
  } finally { await f.close(); }
});

it("inspects without writes, registers one governed job and recovers the exact original placement", async () => {
  const f = await fixture();
  try {
    const mover = vi.spyOn(ImportExecutor.prototype, "execute");
    const originalJournal = await f.db.selectFrom("file_operations").selectAll().where("plan_id", "=", f.planId).orderBy("step_index").execute();
    const before = await f.snapshot(), read = await f.read();
    expect(read.statusCode, read.body).toBe(200);
    expect(read.body).not.toContain(f.root);
    const data = read.json();
    expect(data).toMatchObject({ workIdentityId: f.workId, editionId: f.editionId, truncated: false,
      imports: [expect.objectContaining({ planId: f.planId, status: "pending", journalStatus: "completed", recoveryAllowed: true })] });
    expect(await f.snapshot()).toEqual(before);
    const expectedRevision = data.imports[0].reviewRevision;
    const response = await f.recover({ expectedRevision });
    expect(response.statusCode, response.body).toBe(202);
    const ack = response.json();
    expect(ack).toMatchObject({ accepted: true, planId: f.planId, editionId: f.editionId, workIdentityId: f.workId,
      reviewRevision: expectedRevision, status: "queued" });
    const job = await f.runtime.engine.get(ack.jobId);
    expect(job).toMatchObject({ type: "books.import-recover", status: "queued", max_attempts: 1 });
    expect(f.runtime.governor.profileFor(job!)).toMatchObject({ workload: "import", resourceClass: "disk" });
    expect((await f.snapshot()).files).toEqual([]);
    const again = await f.recover({ expectedRevision });
    expect(again.statusCode, again.body).toBe(202);
    expect(again.json()).toMatchObject({ jobId: ack.jobId, status: "reused" });
    expect((await f.finish(ack.jobId)).status).toBe("succeeded");
    expect(mover).not.toHaveBeenCalled();
    expect(await f.db.selectFrom("file_operations").selectAll().where("plan_id", "=", f.planId).orderBy("step_index").execute()).toEqual(originalJournal);
    expect((await f.snapshot()).files).toHaveLength(1);
    expect(await readFile(f.target)).toEqual(f.original);
    expect((await f.read()).json().imports[0]).toMatchObject({ status: "completed", recoveryAllowed: false });
  } finally { await f.close(); }
});

it.each(["session", "observe"] as const)("rolls back registration and %s drift after its queued audit", async (state) => {
  const f = await fixture();
  try {
    const expectedRevision = (await f.read()).json().imports[0].reviewRevision, before = await f.snapshot();
    const sessions = await f.db.selectFrom("sessions").select(["user_id", "created_at", "expires_at", "mfa_verified_at"]).execute();
    const mode = await f.db.selectFrom("app_settings").selectAll().where("key", "=", "runtime.denyAllSideEffects").execute();
    if (state === "session")
      await sql`CREATE TRIGGER book_recovery_session_drift AFTER INSERT ON events WHEN NEW.type = 'books.import.recovery.queued'
        BEGIN DELETE FROM sessions; END`.execute(f.db);
    else
      await sql`CREATE TRIGGER book_recovery_observe_drift AFTER INSERT ON events WHEN NEW.type = 'books.import.recovery.queued'
        BEGIN UPDATE app_settings SET value = '1' WHERE key = 'runtime.denyAllSideEffects'; END`.execute(f.db);
    const refused = await f.recover({ expectedRevision });
    expect(refused.statusCode, refused.body).toBe(403);
    expect(await f.snapshot()).toEqual(before);
    expect(await f.db.selectFrom("sessions").select(["user_id", "created_at", "expires_at", "mfa_verified_at"]).execute()).toEqual(sessions);
    expect(await f.db.selectFrom("app_settings").selectAll().where("key", "=", "runtime.denyAllSideEffects").execute()).toEqual(mode);
  } finally { await f.close(); }
});

it.each(["malformed", "oversized"] as const)("shows %s retained evidence as review-only", async (kind) => {
  const f = await fixture();
  try {
    const expectedRevision = (await f.read()).json().imports[0].reviewRevision;
    await f.db.updateTable("book_import_fulfillments").set({ payload: kind === "malformed" ? "{" : "x".repeat(300_000) })
      .where("plan_id", "=", f.planId).execute();
    const before = await f.snapshot(), response = await f.read();
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().imports).toEqual([expect.objectContaining({ planId: f.planId,
      status: "review_required", format: null, recoveryAllowed: false, targetRelativePath: null, reviewRevision: null })]);
    expect((await f.recover({ expectedRevision })).statusCode).toBe(409);
    expect(await f.snapshot()).toEqual(before);
  } finally { await f.close(); }
});

it("rejects stale reviews, scope substitutions and request overrides before enqueuing", async () => {
  const f = await fixture();
  try {
    const data = (await f.read()).json(), expectedRevision = data.imports[0].reviewRevision, before = await f.snapshot();
    expect((await f.recover({ expectedRevision: "0".repeat(64) })).statusCode).toBe(409);
    expect((await f.recover({ expectedRevision, targetPath: f.target })).statusCode).toBe(400);
    expect((await f.recover({ expectedRevision }, randomUUID())).statusCode).toBe(409);
    const other = await new BookRepository(f.db).addEdition(f.workId, { kind: "ebook" });
    expect((await f.recover({ expectedRevision }, f.planId,
      f.base.replace(f.editionId, other))).statusCode).toBe(409);
    expect(await f.snapshot()).toEqual(before);
  } finally { await f.close(); }
});

it("rolls back a queued job when administrator authority changes during registration", async () => {
  const f = await fixture();
  try {
    const expectedRevision = (await f.read()).json().imports[0].reviewRevision, before = await f.snapshot();
    await sql`CREATE TRIGGER book_recovery_role_drift AFTER INSERT ON jobs WHEN NEW.type = 'books.import-recover'
      BEGIN UPDATE users SET role = 'user' WHERE username = 'admin'; END`.execute(f.db);
    expect((await f.recover({ expectedRevision })).statusCode).toBe(403);
    expect(await f.snapshot()).toEqual(before);
    expect((await f.db.selectFrom("users").select("role").where("id", "=", f.actor.id).executeTakeFirstOrThrow()).role).toBe("admin");
  } finally { await f.close(); }
});

it("refuses Observe mode before job registration", async () => {
  const f = await fixture();
  try {
    const expectedRevision = (await f.read()).json().imports[0].reviewRevision;
    expect((await f.app.inject({ method: "PUT", url: "/api/v1/operations/observe",
      headers: { cookie: f.cookie }, payload: { enabled: true } })).statusCode).toBe(200);
    const before = await f.snapshot();
    const refused = await f.recover({ expectedRevision });
    expect(refused.statusCode, refused.body).toBe(503);
    expect(refused.body).toMatch(/observe|side.effect|denied/i);
    expect(await f.snapshot()).toEqual(before);
  } finally { await f.close(); }
});

it("rechecks the queued actor in the real worker rather than trusting the initial request", async () => {
  const f = await fixture();
  try {
    const expectedRevision = (await f.read()).json().imports[0].reviewRevision;
    const response = await f.recover({ expectedRevision });
    expect(response.statusCode, response.body).toBe(202);
    await f.db.updateTable("users").set({ role: "user" }).where("id", "=", f.actor.id).execute();
    expect((await f.finish(response.json().jobId)).status).toBe("failed");
    expect((await f.snapshot()).files).toEqual([]);
    expect((await f.snapshot()).intents[0]!.status).toBe("pending");
    expect(await readFile(f.target)).toEqual(f.original);
  } finally { await f.close(); }
});

describe("server recovery evidence boundary", () => {
  it.each(["audit", "grant"] as const)("rolls back registered job actor substitution during its final %s", async (phase) => {
    const f = await fixture();
    try {
      const actor = await f.db.selectFrom("users").selectAll().where("id", "=", f.actor.id).executeTakeFirstOrThrow();
      const replacementId = randomUUID();
      await f.db.insertInto("users").values({ ...actor, id: replacementId, username: "replacement-admin" }).execute();
      const expectedRevision = (await f.read()).json().imports[0].reviewRevision, before = await f.snapshot();
      let finalGrantReached = false;
      if (phase === "audit") {
        await sql.raw(`CREATE TRIGGER book_recovery_actor_substitution AFTER INSERT ON events
          WHEN NEW.type = 'books.import.recovery.queued'
          BEGIN UPDATE jobs SET payload = json_set(payload, '$.actorId', '${replacementId}')
          WHERE id = NEW.job_id; END`).execute(f.db);
      } else {
        const authorize = f.runtime.authorizeDatabaseMutation;
        let transactionGrants = 0;
        vi.spyOn(f.runtime, "authorizeDatabaseMutation").mockImplementation(async (trx, op) => {
          const grant = await authorize(trx, op);
          if (trx.isTransaction && ++transactionGrants === 2) {
            finalGrantReached = true;
            const job = await trx.selectFrom("jobs").select(["id", "payload"])
              .where("type", "=", "books.import-recover").executeTakeFirstOrThrow();
            await trx.updateTable("jobs").set({ payload: JSON.stringify({ ...JSON.parse(job.payload), actorId: replacementId }) })
              .where("id", "=", job.id).execute();
          }
          return grant;
        });
      }
      const refused = await f.recover({ expectedRevision });
      if (phase === "grant") expect(finalGrantReached).toBe(true);
      expect(refused.statusCode, refused.body).toBe(409);
      expect(await f.snapshot()).toEqual(before);
      expect(await f.db.selectFrom("events").select("id").where("type", "=", "books.import.recovery.queued").execute()).toEqual([]);
    } finally { await f.close(); }
  });
  it.each(["payload", "resource"] as const)("refuses recovery job %s drift during its final valid grant", async (kind) => {
    const f = await fixture();
    const worker = new JobEngine(f.db, { governor: f.runtime.governor, pollMs: 10 });
    try {
      const expectedRevision = (await f.read()).json().imports[0].reviewRevision;
      const queued = await f.recover({ expectedRevision });
      expect(queued.statusCode).toBe(202);
      const jobId = queued.json().jobId;
      const originalJob = await f.runtime.engine.get(jobId);
      const authorize = f.runtime.authorizeDatabaseMutation;
      let transactionGrants = 0;
      // A separate real worker owns generation/resource leases; no replacement handler or fake ctx.
      worker.registerHandler("books.import-recover", (ctx) => executeBookImportRecovery(f.db, {
        ...f.runtime,
        authorizeDatabaseMutation: async (trx, op) => {
          const grant = await authorize(trx, op);
          if (trx.isTransaction && ++transactionGrants === 2) {
            if (kind === "payload") await trx.updateTable("jobs").set({
              payload: JSON.stringify({ ...JSON.parse(originalJob!.payload), actorId: randomUUID() }),
            }).where("id", "=", jobId).execute();
            else await trx.updateTable("jobs").set({ resource_ref: `book-edition:${randomUUID()}` })
              .where("id", "=", jobId).execute();
          }
          return grant;
        },
      }, ctx));
      const completed = await f.finish(jobId, worker);
      expect(transactionGrants).toBe(2);
      expect(completed.status).toBe("failed");
      expect(completed.payload).toBe(originalJob!.payload);
      expect(completed.resource_ref).toBe(originalJob!.resource_ref);
      expect((await f.snapshot()).files).toEqual([]);
      expect((await f.snapshot()).intents[0]!.status).toBe("pending");
      expect(await readFile(f.target)).toEqual(f.original);
    } finally { await worker.stop(); await f.close(); }
  });
  it("inspects real admitted grab/job provenance without changing the retained placement", async () => {
    const f = await fixture(true);
    try {
      expect(f.grabId).not.toBeNull();
      expect(f.originJobId).not.toBeNull();
      const before = await f.snapshot(), response = await f.read();
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ truncated: false,
        imports: [expect.objectContaining({ planId: f.planId, recoveryAllowed: true })] });
      expect(await f.db.selectFrom("grabs").select("import_plan_id").where("id", "=", f.grabId!)
        .executeTakeFirstOrThrow()).toEqual({ import_plan_id: f.planId });
      expect(await f.snapshot()).toEqual(before);
      expect(await readFile(f.target)).toEqual(f.original);
    } finally { await f.close(); }
  });

  it.each(["malformed plan", "oversized plan", "invalid journal status", "malformed receipt", "oversized receipt", "missing operation"] as const)(
    "keeps %s review-only and refuses registration before any recovery job",
    async (kind) => {
      const f = await fixture();
      try {
        const expectedRevision = (await f.read()).json().imports[0].reviewRevision;
        const steps = await f.db.selectFrom("file_operations").selectAll().where("plan_id", "=", f.planId)
          .orderBy("step_index").execute();
        const placement = steps.find((step) => JSON.parse(step.expected).targetReceipt !== undefined);
        expect(placement).toBeDefined();
        if (kind === "malformed plan" || kind === "oversized plan") {
          await f.db.updateTable("import_plans").set({ plan: kind === "malformed plan" ? "{" : "x".repeat(8_000_001) })
            .where("id", "=", f.planId).execute();
        } else if (kind === "invalid journal status") {
          await sql`update import_plans set status = ${"unproven-completion"} where id = ${f.planId}`.execute(f.db);
        } else if (kind === "missing operation") {
          await f.db.deleteFrom("file_operations").where("id", "=", placement!.id).execute();
        } else {
          const expected = JSON.parse(placement!.expected);
          expect(expected.targetReceipt.type).toBe("file");
          expected.targetReceipt = kind === "malformed receipt" ? { type: "file" }
            : { ...expected.targetReceipt, padding: "x".repeat(64_001) };
          await f.db.updateTable("file_operations").set({ expected: JSON.stringify(expected) })
            .where("id", "=", placement!.id).execute();
        }
        const mover = vi.spyOn(ImportExecutor.prototype, "execute"), before = await f.snapshot();
        const listing = await f.read();
        expect(listing.statusCode).toBe(200);
        const row = listing.json().imports.find((item: { planId: string }) => item.planId === f.planId);
        expect(row).toBeDefined();
        expect.soft(row.recoveryAllowed).toBe(false);
        expect.soft(row.reason).toEqual(expect.any(String));
        expect.soft(row.reason).not.toBe("");
        expect(await f.snapshot()).toEqual(before);
        const refused = await f.recover({ expectedRevision });
        expect.soft(refused.statusCode, "Unprovable durable evidence must refuse before enqueue").toBe(409);
        const jobs = await f.db.selectFrom("jobs").select("id").where("type", "=", "books.import-recover").execute();
        expect.soft(jobs).toEqual([]);
        expect.soft(await f.snapshot()).toEqual(before);
        expect(mover).not.toHaveBeenCalled();
        expect(await readFile(f.target)).toEqual(f.original);
      } finally { await f.close(); }
    }
  );

  it.each(["recovery job id", "recovery job status", "journal status", "origin job status"] as const)(
    "bounds %s before SQL hydration and returns a bounded read-only HTTP inspection",
    async (kind) => {
      const f = await fixture(kind === "origin job status");
      try {
        const oversized = "x".repeat(20_000);
        if (kind.startsWith("recovery job")) {
          const expectedRevision = (await f.read()).json().imports[0].reviewRevision;
          const queued = await f.recover({ expectedRevision });
          expect(queued.statusCode).toBe(202);
          const jobId = queued.json().jobId;
          if (kind === "recovery job id")
            await f.db.updateTable("jobs").set({ id: oversized }).where("id", "=", jobId).execute();
          else await sql`update jobs set status = ${oversized} where id = ${jobId}`.execute(f.db);
        } else if (kind === "journal status") {
          await sql`update import_plans set status = ${oversized} where id = ${f.planId}`.execute(f.db);
        } else {
          expect(f.originJobId).not.toBeNull();
          await sql`update jobs set status = ${oversized} where id = ${f.originJobId}`.execute(f.db);
        }
        const before = await f.snapshot();
        let oversizedHydrations = 0;
        const observed = f.db.withPlugin({
          transformQuery: ({ node }) => node,
          async transformResult({ result }) {
            for (const row of result.rows)
              for (const value of Object.values(row as Record<string, unknown>))
                if (typeof value === "string" && Buffer.byteLength(value, "utf8") > 16_384) oversizedHydrations++;
            return result;
          },
        });
        const page = await listBookImportRecoveries(observed, f.runtime, f.workId, f.editionId);
        expect.soft(oversizedHydrations, "SQL inspection must not hydrate oversized evidence").toBe(0);
        expect.soft(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThan(16_384);
        expect.soft(page.imports.find((row) => row.planId === f.planId)?.recoveryAllowed).toBe(false);
        const response = await f.read();
        expect(response.statusCode).toBe(200);
        expect.soft(Buffer.byteLength(response.body, "utf8")).toBeLessThan(16_384);
        expect.soft(response.json().imports.find((row: { planId: string }) => row.planId === f.planId)?.recoveryAllowed).toBe(false);
        expect(await f.snapshot()).toEqual(before);
        expect(await readFile(f.target)).toEqual(f.original);
      } finally { await f.close(); }
    }
  );

  it("reports a short malformed legacy plan ID as incomplete beside the valid retained import", async () => {
    const f = await fixture();
    try {
      const corruptId = "legacy-invalid-plan";
      const originalPlan = await f.db.selectFrom("import_plans").selectAll().where("id", "=", f.planId).executeTakeFirstOrThrow();
      const originalIntent = await f.db.selectFrom("book_import_fulfillments").selectAll()
        .where("plan_id", "=", f.planId).executeTakeFirstOrThrow();
      // Explicit corrupt legacy evidence is never passed through admission or given a receipt.
      await f.db.insertInto("import_plans").values({ ...originalPlan, id: corruptId,
        status: "needs_review", plan: "{", op_count: 0, completed_at: null, error: "Explicit corrupt legacy fixture" }).execute();
      await f.db.insertInto("book_import_fulfillments").values({ ...originalIntent, plan_id: corruptId, payload: "{" }).execute();
      const before = await f.snapshot(), response = await f.read();
      expect(response.statusCode).toBe(200);
      const data = response.json();
      expect(data.imports).toContainEqual(expect.objectContaining({ planId: f.planId }));
      expect.soft(data.truncated, "A skipped malformed retained ID must make inspection incomplete").toBe(true);
      expect(data.imports.some((row: { planId: string }) => row.planId === corruptId)).toBe(false);
      expect(await f.snapshot()).toEqual(before);
      expect(await readFile(f.target)).toEqual(f.original);
    } finally { await f.close(); }
  });
});
