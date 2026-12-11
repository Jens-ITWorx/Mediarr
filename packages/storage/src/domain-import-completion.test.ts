import { randomUUID } from "node:crypto";
import fsp, { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { sql } from "@mediarr/database";
import { ImportExecutor } from "./executor.js";
import { planImport } from "./plan.js";
import { testDomainImportAuthority, testWriteAuthorizer } from "./testing.js";
import {
  prepareDomainImport, admitDomainImport, executeDomainImport, completeDomainImport,
  findDomainImport, domainImportDigest, domainImportRecord, domainImportString,
  prepareDomainImportProbe, retainDomainImportStaging, cleanupCompletedDomainImportStaging,
} from "./domain-import-completion.js";
import { clearTopologyCache } from "./topology.js";
import * as mounts from "./mount-boundary.js";

for (const directories of [1, 2]) it(`refuses a target-parent swap at uncached probe ${directories} without any outside probe write`, async () => {
  clearTopologyCache();
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-domain-probe-"));
  const library = path.join(dir, "library"), outside = path.join(dir, "outside"), source = path.join(dir, "source.bin");
  const parents = Array.from({ length: directories }, (_, index) => path.join(library, `target-${index}`));
  await mkdir(library); await mkdir(outside);
  const outsideReal = await fsp.realpath(outside);
  for (const parent of parents) await mkdir(parent);
  await writeFile(source, "generated probe-boundary fixture");
  const firstParentReal = await fsp.realpath(parents[0]!);
  const observedWrites: string[] = [], rawWrite = fsp.writeFile;
  let swapped = false;
  const swapParent = async () => {
    const parent = parents[directories - 1]!;
    await fsp.rename(parent, `${parent}-original`);
    await fsp.symlink(outside, parent, process.platform === "win32" ? "junction" : "dir");
    swapped = true;
  };
  const writes = vi.spyOn(fsp, "writeFile").mockImplementation(async (...args) => {
    const parent = typeof args[0] === "string" && path.basename(args[0]).startsWith(".mediarr-probe-")
      ? await fsp.realpath(path.dirname(args[0])) : null;
    if (parent) observedWrites.push(parent);
    const result = await rawWrite(...args);
    // Independent of the authorizer's call count: the first REAL inside probe invalidates the
    // second target. Reusing its old grant would now write a transient probe outside the root.
    if (directories === 2 && parent === firstParentReal && !swapped) await swapParent();
    return result;
  });
  try {
    const targets = parents.map(parent => path.join(parent, "placed.bin"));
    const probe = await prepareDomainImportProbe({ libraryRoot: library, targetPaths: targets,
      assertCurrent: async () => undefined, authorizeWrite: async () => {
        if (directories === 1) await swapParent();
        return testWriteAuthorizer()();
      } });
    let refusal: unknown;
    try { await planImport({ files: targets.map(targetPath => ({ sourcePath: source, targetPath })),
      policy: { preferHardlink: true, allowReflink: true, allowMove: false }, preserveSource: true,
      authorizeProbe: probe.authorizeProbe }); } catch (error) { refusal = error; }
    expect(observedWrites.filter(parent => parent === outsideReal)).toEqual([]);
    expect(await fsp.readdir(outside)).toEqual([]);
    expect(refusal).toMatchObject({ message: expect.stringContaining("target containment changed before topology probe") });
    if (directories === 2) expect(observedWrites).toContain(await fsp.realpath(parents[0]!)); // First native probe really ran.
    else expect(observedWrites).toEqual([]);
    expect(await readFile(source, "utf8")).toBe("generated probe-boundary fixture");
  } finally { writes.mockRestore(); clearTopologyCache(); await rm(dir, { recursive: true, force: true }); }
});

it("does not probe the outside ancestor of a not-yet-created declared library root", async () => {
  clearTopologyCache();
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-domain-new-root-"));
  const source = path.join(dir, "source.bin"), library = path.join(dir, "missing-library"), target = path.join(library, "target.bin");
  await writeFile(source, "generated fallback fixture");
  const writes = vi.spyOn(fsp, "writeFile");
  try {
    const probe = await prepareDomainImportProbe({ libraryRoot: library, targetPaths: [target],
      authorizeWrite: testWriteAuthorizer(), assertCurrent: async () => undefined });
    const plan = await planImport({ files: [{ sourcePath: source, targetPath: target }],
      policy: { preferHardlink: true, allowReflink: true, allowMove: false }, preserveSource: true,
      authorizeProbe: probe.authorizeProbe });
    expect(plan.files[0]!.strategy).toBe("copy");
    expect(writes).not.toHaveBeenCalled();
    await expect(fsp.lstat(library)).rejects.toMatchObject({ code: "ENOENT" });
  } finally { writes.mockRestore(); clearTopologyCache(); await rm(dir, { recursive: true, force: true }); }
});

for (const dialect of await testDialects()) describe(`durable domain completion [${dialect.name}]`, () => {
  async function fixture(ownedCopied = false) {
    const context = await dialect.create(), db = context.handle.db;
    await db.updateTable("app_settings").set({ value: "0" }).where("key", "=", "runtime.denyAllSideEffects").execute();
    const dir = await mkdtemp(path.join(tmpdir(), "mediarr-domain-completion-"));
    const staging = path.join(dir, "staging"), library = path.join(dir, "library");
    await mkdir(staging); await mkdir(library);
    const source = path.join(staging, "media.bin"), target = path.join(library, "media.bin");
    await writeFile(source, "original generated bytes");
    const mountObservation = ownedCopied ? vi.spyOn(mounts, "observeMountContext").mockImplementation(async (file, kind, expected) => {
      const current = await fsp.lstat(file, { bigint: true });
      const identity = { deviceId: String(current.dev), inode: String(current.ino) };
      if (expected && (expected.deviceId !== identity.deviceId || expected.inode !== identity.inode)) return null;
      return { ...identity, key: kind === "file" ? "owned-source-mount" : "library-target-mount" };
    }) : null;
    const plan = await planImport({ probeCapabilities: false,
      files: [{ sourcePath: source, targetPath: target }],
      policy: { preferHardlink: false, allowReflink: false, allowMove: true }, preserveSource: false,
      retainCopiedSource: ownedCopied });
    const authority = testDomainImportAuthority(), entityId = randomUUID();
    const intent = await prepareDomainImport(db, { domain: "creator", entityId, sourceKey: "synthetic-source",
      bindingDigest: domainImportDigest([entityId]), libraryRoot: library, stagingRoot: staging, plan,
      data: { originalFileAssetId: null }, authority });
    const executor = new ImportExecutor(db, { authorizeWrite: testWriteAuthorizer() });
    const admit = () => executor.createPlan(plan, trx => admitDomainImport(trx, intent, authority, async () => undefined));
    const complete = (fail = false) => completeDomainImport(db, plan.id, authority, {
      assertBinding: async () => undefined,
      link: async trx => {
        await trx.insertInto("app_settings").values({ key: `completion:${entityId}`, value: "linked", updated_at: new Date().toISOString() }).execute();
        if (fail) throw new Error("simulated metadata failure after link");
        return { file: target };
      },
      parseResult: value => ({ file: domainImportString(domainImportRecord(value).file) }),
    });
    return { db, plan, source, target, staging, authority, executor, intent, entityId, admit, complete,
      cleanup: async () => { mountObservation?.mockRestore(); await context.cleanup(); await rm(dir, { recursive: true, force: true }); } };
  }

  it("atomically admits context with the entire original journal", async () => {
    const f = await fixture();
    try {
      await expect(f.executor.createPlan(f.plan, trx => admitDomainImport(trx, f.intent, f.authority,
        async () => { throw new Error("binding changed"); }))).rejects.toThrow("binding changed");
      expect(await f.db.selectFrom("import_plans").select("id").execute()).toEqual([]);
      expect(await f.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
      expect(await f.db.selectFrom("domain_import_completions").select("plan_id").execute()).toEqual([]);
    } finally { await f.cleanup(); }
  });

  it("completes original placed bytes after source loss, rolling back all failed metadata then finishing once", async () => {
    const f = await fixture();
    try {
      await f.admit();
      await executeDomainImport(f.db, f.plan.id, f.authority, { authorizeWrite: testWriteAuthorizer(), assertBinding: async () => undefined });
      await rm(f.staging, { recursive: true });
      await expect(f.complete(true)).rejects.toThrow("canonical metadata finalization failed");
      expect(await f.db.selectFrom("file_assets").select("id").execute()).toEqual([]);
      expect(await f.db.selectFrom("ownership_claims").select("id").execute()).toEqual([]);
      expect(await f.db.selectFrom("app_settings").select("key").where("key", "=", `completion:${f.entityId}`).execute()).toEqual([]);
      expect((await findDomainImport(f.db, "creator", f.entityId))?.intent.planId).toBe(f.plan.id);
      expect(await f.complete()).toEqual({ file: f.target });
      expect(await f.complete()).toEqual({ file: f.target });
      expect(await readFile(f.target, "utf8")).toBe("original generated bytes");
      expect(await f.db.selectFrom("import_plans").select("id").execute()).toEqual([{ id: f.plan.id }]);
      expect(await f.db.selectFrom("file_assets").select("id").execute()).toHaveLength(1);
      expect((await f.db.selectFrom("domain_import_completions").select("status").executeTakeFirstOrThrow()).status).toBe("completed");
    } finally { await f.cleanup(); }
  });

  it("resumes a genuinely interrupted original move after placement consumed its source", async () => {
    const f = await fixture();
    try {
      await f.admit();
      const crashing = new ImportExecutor(f.db, { authorizeWrite: testWriteAuthorizer(), failpoint: { stepIndex: 1, when: "after-mark" } });
      await expect(crashing.execute(f.plan.id)).rejects.toThrow();
      await expect(readFile(f.source)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(f.target, "utf8")).toBe("original generated bytes");
      await executeDomainImport(f.db, f.plan.id, f.authority, { authorizeWrite: testWriteAuthorizer(), assertBinding: async () => undefined });
      expect(await f.complete()).toEqual({ file: f.target });
      expect(await f.db.selectFrom("import_plans").select("id").execute()).toEqual([{ id: f.plan.id }]);
    } finally { await f.cleanup(); }
  });

  it.skipIf(process.platform !== "linux")("retains cross-mount owned staging through interrupted placement and metadata failure, then cleans only with current authority", async () => {
    const f = await fixture(true);
    try {
      expect(f.plan.files[0]).toMatchObject({ strategy: "copy", crossDevice: false });
      expect(f.plan.files[0]!.moveMode).toBeUndefined();
      expect(f.plan.requiredBytes).toBe(Buffer.byteLength("original generated bytes"));
      expect(f.plan.volumeReservations.reduce((sum, volume) => sum + volume.bytes, 0)).toBe(f.plan.requiredBytes);
      await f.admit();
      const steps = await f.db.selectFrom("file_operations").select("kind").where("plan_id", "=", f.plan.id).orderBy("step_index").execute();
      expect(steps.map(step => step.kind)).toEqual(["mkdir", "copy", "verify", "place", "verify"]);
      const crashing = new ImportExecutor(f.db, { authorizeWrite: testWriteAuthorizer(), failpoint: { stepIndex: 3, when: "after-mark" } });
      await expect(crashing.execute(f.plan.id)).rejects.toThrow();
      expect(await readFile(f.source, "utf8")).toBe("original generated bytes");
      expect(await readFile(f.target, "utf8")).toBe("original generated bytes");
      expect(await retainDomainImportStaging(f.db, f.plan.id, f.staging)).toBe(true);
      await executeDomainImport(f.db, f.plan.id, f.authority, { authorizeWrite: testWriteAuthorizer(), assertBinding: async () => undefined });
      await expect(f.complete(true)).rejects.toThrow("canonical metadata finalization failed");
      expect(await retainDomainImportStaging(f.db, f.plan.id, f.staging)).toBe(true);
      await cleanupCompletedDomainImportStaging(f.db, f.plan.id, f.authority, testWriteAuthorizer());
      expect(await readFile(f.source, "utf8")).toBe("original generated bytes");
      expect(await f.db.selectFrom("file_assets").select("id").execute()).toEqual([]);
      expect(await f.complete()).toEqual({ file: f.target });
      expect(await f.complete()).toEqual({ file: f.target });
      await cleanupCompletedDomainImportStaging(f.db, f.plan.id, f.authority, async () => null);
      expect(await retainDomainImportStaging(f.db, f.plan.id, f.staging)).toBe(true); // Caller finally cannot bypass denied cleanup.
      expect(await readFile(f.source, "utf8")).toBe("original generated bytes");
      await expect(cleanupCompletedDomainImportStaging(f.db, f.plan.id,
        { authorizeMutation: async () => null }, testWriteAuthorizer())).rejects.toThrow("authority is denied");
      expect(await readFile(f.source, "utf8")).toBe("original generated bytes");
      const foreign = path.join(f.staging, "unrecognized.bin");
      await writeFile(foreign, "foreign generated fixture");
      await expect(cleanupCompletedDomainImportStaging(f.db, f.plan.id, f.authority, testWriteAuthorizer()))
        .rejects.toThrow("unrecognized object in owned staging");
      expect(await readFile(foreign, "utf8")).toBe("foreign generated fixture");
      expect(await readFile(f.source, "utf8")).toBe("original generated bytes");
      await rm(foreign);
      await writeFile(f.source, "changed staging bytes");
      await expect(cleanupCompletedDomainImportStaging(f.db, f.plan.id, f.authority, testWriteAuthorizer())).rejects.toThrow();
      expect(await readFile(f.source, "utf8")).toBe("changed staging bytes");
      expect(await readFile(f.target, "utf8")).toBe("original generated bytes");
      await writeFile(f.source, "original generated bytes");
      await cleanupCompletedDomainImportStaging(f.db, f.plan.id, f.authority, testWriteAuthorizer());
      await expect(fsp.lstat(f.staging)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(f.target, "utf8")).toBe("original generated bytes");
      expect(await f.db.selectFrom("import_plans").select("id").execute()).toEqual([{ id: f.plan.id }]);
      expect(await f.db.selectFrom("file_assets").select("id").execute()).toHaveLength(1);
      expect(await f.db.selectFrom("app_settings").select("key").where("key", "=", `completion:${f.entityId}`).execute()).toHaveLength(1);
    } finally { await f.cleanup(); }
  });

  it("holds replaced target bytes and current mutation denial without publishing an inventory attachment", async () => {
    const f = await fixture();
    try {
      await f.admit(); await f.executor.execute(f.plan.id);
      await writeFile(f.target, "different bytes");
      await expect(f.complete()).rejects.toThrow();
      await expect(executeDomainImport(f.db, f.plan.id, { authorizeMutation: async () => null }, {
        authorizeWrite: testWriteAuthorizer(), assertBinding: async () => undefined })).rejects.toThrow("authority is denied");
      expect(await f.db.selectFrom("file_assets").select("id").execute()).toEqual([]);
      expect((await f.db.selectFrom("domain_import_completions").select("status").executeTakeFirstOrThrow()).status).toBe("pending");
    } finally { await f.cleanup(); }
  });

  it.skipIf(dialect.name !== "postgres")("holds current actor and Observe rows through the PG metadata commit", async () => {
    const f = await fixture();
    try {
      await f.admit(); await f.executor.execute(f.plan.id);
      const actorId = randomUUID(), jobId = randomUUID(), now = new Date().toISOString();
      await f.db.insertInto("users").values({ id: actorId, username: `fixture-${actorId}`, password_hash: "fixture-not-used-for-login",
        role: "admin", disabled_at: null, created_at: now, updated_at: now }).execute();
      await f.db.insertInto("jobs").values({ id: jobId, type: "fixture.metadata-lock-owner", status: "running", priority: 0,
        resource_ref: null, payload: "{}", idempotency_key: null, attempt: 1, max_attempts: 1, backoff_base_ms: 1,
        run_at: now, timeout_ms: null, queued_at: now, started_at: now, finished_at: null, lease_expires_at: null,
        heartbeat_at: null, worker_id: "fixture", cancel_requested: 0, parent_job_id: null, progress_current: null,
        progress_total: null, progress_unit: null, phase: null, result: null, error: null, correlation_id: randomUUID(),
        workload: null, waiting_reason: null, execution_generation: 1, actor_user_id: actorId }).execute();
      const blockedUpdate = (kind: "actor" | "observe") => f.db.transaction().execute(async other => {
        await sql`set local lock_timeout = '100ms'`.execute(other);
        if (kind === "actor") await other.updateTable("users").set({ disabled_at: now }).where("id", "=", actorId).execute();
        else await other.updateTable("app_settings").set({ value: "1" }).where("key", "=", "runtime.denyAllSideEffects").execute();
      });
      await completeDomainImport(f.db, f.plan.id, { ...f.authority, jobId }, {
        assertBinding: async () => undefined,
        link: async () => {
          await expect(blockedUpdate("actor")).rejects.toMatchObject({ code: "55P03" });
          await expect(blockedUpdate("observe")).rejects.toMatchObject({ code: "55P03" });
          return { file: f.target };
        },
        parseResult: value => ({ file: domainImportString(domainImportRecord(value).file) }),
      });
      await expect(blockedUpdate("actor")).resolves.toBeUndefined();
      await expect(blockedUpdate("observe")).resolves.toBeUndefined();
    } finally { await f.cleanup(); }
  });
});
