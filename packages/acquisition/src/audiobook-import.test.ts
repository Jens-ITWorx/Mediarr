import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nowIso, sql, type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  AudiobookRepository,
  readAudiobookAcquisitionMaterial,
  readAudiobookAcquisitionIntent,
  recordAudiobookAcquisitionIntent,
  serializeAudiobookAcquisitionPayload,
  type AudiobookAcquisitionPayload,
  type AudiobookDesiredAssignmentDescriptor,
  type AudioProbeRunner,
} from "@mediarr/audiobooks";
import { ImportExecutor } from "@mediarr/storage";
import { mintTestCapability } from "@mediarr/effects/testing";
import { createAudiobookDomainMatcher, type DecisionPolicy } from "@mediarr/release-engine";
import {
  importAcquiredAudiobook,
  preflightAcquiredAudiobookImport,
  type AcquiredAudiobookImportDeps,
} from "./audiobook-import.js";
import { createAcquisitionImportRegistry } from "./domain-import-handlers.js";

describe.each(await testDialects())("Acquired Audio import [$name]", ({ create, name }) => {
  let ctx: TestDbContext, db: Db;
  let tmp: string, root: string, library: string, file: string, grabId: string, editionId: string;
  let deps: AcquiredAudiobookImportDeps, policy: DecisionPolicy, active: boolean, metadata: boolean;
  let codec: string, probeCalls: number;
  let desiredAssignment: AudiobookDesiredAssignmentDescriptor | undefined;
  const probe: AudioProbeRunner = async () => {
    probeCalls++;
    return JSON.stringify({
      format: { format_name: "mp3", duration: "60", bit_rate: "128000", tags: { track: "1" } },
      streams: [{ codec_type: "audio", codec_name: codec, channels: 2, duration: "60", tags: {} }],
      chapters: [],
    });
  };
  beforeEach(async () => {
    ctx = await create();
    db = ctx.handle.db;
    tmp = await mkdtemp(path.join(tmpdir(), "mediarr-acquired-audio-"));
    root = path.join(tmp, "download");
    library = path.join(tmp, "library");
    await mkdir(root);
    file = path.join(root, "part-1.mp3");
    await writeFile(file, "Synthetic preserved audio source");
    active = true;
    metadata = true;
    codec = "mp3";
    probeCalls = 0;
    desiredAssignment = undefined;
    const repo = new AudiobookRepository(db);
    const author = await repo.findOrCreateAuthor({ name: "Acquired Author" });
    const work = await repo.findOrCreateWork(author, { title: "Acquired Audio" });
    editionId = await repo.createEdition({ workIdentityId: work, expectedPartCount: 1 });
    const profileId = randomUUID(),
      stamp = nowIso();
    await db
      .insertInto("quality_profiles")
      .values({
        id: profileId,
        name: "Original Audio policy",
        items: "[]",
        quality_groups: null,
        cutoff: "WEBDL-1080p",
        upgrades_allowed: 1,
        min_format_score: 0,
        cutoff_format_score: null,
        format_scores: "{}",
        size_limits: "{}",
        created_at: stamp,
        updated_at: stamp,
      })
      .execute();
    policy = {
      profileId,
      allowedQualities: [],
      cutoff: "WEBDL-1080p",
      upgradesAllowed: true,
      minFormatScore: 0,
      cutoffFormatScore: null,
      formatScores: {},
      sizeLimits: {},
      minimumSeeders: 1,
      formats: [],
      delay: {
        preferredProtocol: "either",
        torrentDelayMinutes: 0,
        usenetDelayMinutes: 0,
        bypassAboveFormatScore: null,
      },
      audioPolicy: { version: 1, target: { version: 1, tier: "lossy", codec: "mp3" } },
    };
    deps = {
      db,
      expectedLibraryRoot: library,
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      authorizeMetadata: async () => (metadata ? mintTestCapability("DB_MUTATE") : null),
      authorizeWrite: async () => mintTestCapability("FILESYSTEM_WRITE"),
      assertActive: async () => {
        if (!active) throw new Error("Synthetic import lease lost");
      },
      probeRunner: probe,
      resolveCurrent: async (trx, resourceRef) => ({
        ...(await readAudiobookAcquisitionMaterial(trx, editionId)),
        libraryRoot: library,
        policy,
        target: { resourceRef, domain: "audiobook", title: "Acquired Audio" },
        intent: {
          domain: "audiobook",
          granularity: "item",
          title: "Acquired Author Acquired Audio",
        },
        matcher: createAudiobookDomainMatcher(() => ({ ok: true })),
        fingerprint: "a".repeat(64),
        ...(desiredAssignment ? { desiredAssignment } : {}),
      }),
    };
    grabId = randomUUID();
    await sql`insert into grabs (id, release_title, resource_ref, status, grabbed_at, correlation_id)
    values (${grabId}, 'Synthetic original Audio', ${`audiobook-edition:${editionId}`}, 'pending', ${stamp}, ${randomUUID()})`.execute(
      db
    );
    const material = await readAudiobookAcquisitionMaterial(db, editionId);
    await db.transaction().execute((trx) =>
      recordAudiobookAcquisitionIntent(
        trx,
        grabId,
        {
          version: 1,
          editionId,
          manual: true,
          materialBindingSha256: material.materialBindingSha256,
          policySha256: createHash("sha256").update(JSON.stringify(policy)).digest("hex"),
          qualityProfileId: null,
          resolvedProfileId: profileId,
          audioTarget: policy.audioPolicy!.target,
          libraryRoot: library,
        },
        deps.authorizeMetadata
      )
    );
    await db.updateTable("grabs").set({ status: "completed" }).where("id", "=", grabId).execute();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx.cleanup();
    await rm(tmp, { recursive: true, force: true });
  });
  const run = () =>
    importAcquiredAudiobook(deps, { grabId, sourceRoot: root, sourceFiles: [{ path: file }] });
  const retained = async () => ({
    intent: await db
      .selectFrom("audiobook_acquisition_intents")
      .selectAll()
      .where("grab_id", "=", grabId)
      .executeTakeFirstOrThrow(),
    grab: await db
      .selectFrom("grabs")
      .select(["status", "resource_ref"])
      .where("id", "=", grabId)
      .executeTakeFirstOrThrow(),
    plans: await db.selectFrom("import_plans").select(["id", "status"]).execute(),
  });
  async function assertUnplaced() {
    expect(await db.selectFrom("import_plans").select("id").execute()).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("Synthetic preserved audio source");
  }

  async function desiredFixture(subroot = false) {
    desiredAssignment = {
      sequence: 1,
      assignmentSha256: "b".repeat(64),
      rootAuthoritySha256: "c".repeat(64),
    };
    if (subroot) library = path.join(library, "selected-audio-root");
    await mkdir(library, { recursive: true });
    const original = await readAudiobookAcquisitionIntent(db, grabId);
    const payload = {
      ...original!.payload,
      version: 2 as const,
      desiredAssignment: { ...desiredAssignment },
      libraryRoot: library,
    };
    await db
      .updateTable("audiobook_acquisition_intents")
      .set({ payload: serializeAudiobookAcquisitionPayload(payload) })
      .where("grab_id", "=", grabId)
      .execute();
    const verify = vi.fn(async (trx: Db, recorded: AudiobookAcquisitionPayload) => {
      expect(trx.isTransaction).toBe(true);
      expect(recorded).toEqual(payload);
      return true;
    });
    deps.verifyAudiobookDesiredScope = verify;
    return { payload, verify };
  }

  it.each(["absent", "refused"] as const)(
    "holds V2 with %s root-scope verification before probes",
    async (mode) => {
      const { verify } = await desiredFixture();
      if (mode === "absent") delete deps.verifyAudiobookDesiredScope;
      else verify.mockResolvedValue(false);
      expect((await run()).status).toBe("review");
      expect(probeCalls).toBe(0);
      await assertUnplaced();
    }
  );

  it.each(["sequence", "assignment", "root-authority", "missing"] as const)(
    "holds V2 on current desired %s drift even when a callback returns true",
    async (change) => {
      await desiredFixture();
      if (change === "sequence") desiredAssignment!.sequence++;
      if (change === "assignment") desiredAssignment!.assignmentSha256 = "d".repeat(64);
      if (change === "root-authority") desiredAssignment!.rootAuthoritySha256 = "e".repeat(64);
      if (change === "missing") desiredAssignment = undefined;
      expect((await run()).status).toBe("review");
      expect(probeCalls).toBe(0);
      await assertUnplaced();
    }
  );

  it("imports V2 into the approved recorded subroot, forwards its original payload, and keeps its plan and goal", async () => {
    const { payload, verify } = await desiredFixture(true);
    const resolve = deps.resolveCurrent;
    const resolver = vi.fn(resolve);
    deps.resolveCurrent = resolver;
    const result = await run();
    expect(result.status, result.reason ?? "").toBe("imported");
    expect(verify).toHaveBeenCalled();
    expect(
      result.files.every((target) => path.relative(library, target).split(path.sep)[0] !== "..")
    ).toBe(true);
    expect(result.files).toHaveLength(1);
    expect(
      resolver.mock.calls.every((call) => JSON.stringify(call[2]) === JSON.stringify(payload))
    ).toBe(true);
    const state = await retained();
    expect(JSON.parse(state.intent.payload)).toEqual(payload);
    expect(state.plans).toHaveLength(1);
    const journal = await db
      .selectFrom("audiobook_import_fulfillments")
      .select("payload")
      .where("plan_id", "=", result.planId!)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(journal.payload).libraryRoot).toBe(payload.libraryRoot);
    const resumed = await importAcquiredAudiobook(deps, { grabId });
    expect(resumed).toMatchObject({ status: "imported", planId: result.planId, files: [] });
    expect((await retained()).intent.payload).toBe(state.intent.payload);
    expect(probeCalls).toBe(1);
  });

  it("keeps measured stream validation authoritative for a V2 approved target", async () => {
    await desiredFixture(true);
    codec = "aac";
    expect((await run()).status).toBe("rejected");
    expect(probeCalls).toBeGreaterThan(0);
    await assertUnplaced();
  });

  it("preflights without probes or effects and imports one exact child with source preservation", async () => {
    const original = (await retained()).intent.payload;
    const resolver = vi.fn(deps.resolveCurrent);
    deps.resolveCurrent = resolver;
    expect(await preflightAcquiredAudiobookImport(deps, { grabId })).toMatchObject({
      status: "ready",
      requiresSources: true,
    });
    expect(probeCalls).toBe(0);
    const result = await run();
    expect(result.status, result.reason ?? "").toBe("imported");
    expect(result.representationId).toBeTruthy();
    expect(await readFile(file, "utf8")).toBe("Synthetic preserved audio source");
    const state = await retained();
    expect(state.plans).toHaveLength(1);
    expect(state.intent).toMatchObject({
      status: "completed",
      plan_id: result.planId,
      representation_id: result.representationId,
    });
    expect(state.grab.status).toBe("imported");
    expect(state.intent.payload).toBe(original);
    expect(JSON.parse(original).version).toBe(1);
    expect(resolver.mock.calls.every((call) => JSON.stringify(call[2]) === original)).toBe(true);
    const second = await importAcquiredAudiobook(deps, { grabId });
    expect(second).toMatchObject({
      status: "imported",
      planId: result.planId,
      representationId: result.representationId,
    });
    expect(second.files).toEqual([]);
    expect((await retained()).plans).toHaveLength(1);
    expect(probeCalls).toBe(1);
  });
  it.each(["material", "policy", "root"] as const)(
    "refuses stale %s before any probe or placement",
    async (what) => {
      if (what === "material")
        await db
          .updateTable("audiobook_editions")
          .set({ publisher: "Foreign publisher" })
          .where("identity_id", "=", editionId)
          .execute();
      if (what === "policy") policy = { ...policy, minFormatScore: 42 };
      if (what === "root") deps.expectedLibraryRoot = path.join(tmp, "changed-library");
      expect((await run()).status).toBe("review");
      expect(probeCalls).toBe(0);
      await assertUnplaced();
    }
  );
  it("does not infer original authority for a legacy grab without its child", async () => {
    await db.deleteFrom("audiobook_acquisition_intents").where("grab_id", "=", grabId).execute();
    expect((await run()).status).toBe("review");
    expect(probeCalls).toBe(0);
    await assertUnplaced();
  });
  it("requires current mapped sources while no journal exists", async () => {
    expect((await importAcquiredAudiobook(deps, { grabId })).status).toBe("review");
    await assertUnplaced();
  });
  it.each(["lost-lease", "missing-lease", "Observe"] as const)(
    "refuses %s before effects",
    async (mode) => {
      if (mode === "lost-lease") active = false;
      if (mode === "missing-lease") Object.assign(deps, { assertActive: undefined });
      if (mode === "Observe") metadata = false;
      expect((await run()).status).toBe("review");
      expect(probeCalls).toBe(0);
      await assertUnplaced();
    }
  );
  it.each(["unknown", "aac"])(
    "rejects measured codec %s outside the original target",
    async (measured) => {
      codec = measured;
      expect((await run()).status).toBe("rejected");
      await assertUnplaced();
    }
  );
  it("stops after lease loss during probing without journaling", async () => {
    deps.probeRunner = async (source) => {
      const result = await probe(source);
      active = false;
      return result;
    };
    expect((await run()).status).toBe("review");
    await assertUnplaced();
  });
  it("resumes only the linked original journal after a crash before placement", async () => {
    const execute = vi
      .spyOn(ImportExecutor.prototype, "execute")
      .mockRejectedValueOnce(new Error("Synthetic placement crash"));
    expect((await run()).status).toBe("review");
    execute.mockRestore();
    const before = await retained();
    expect(before.plans).toHaveLength(1);
    expect(before.intent.status).toBe("journaled");
    expect((await importAcquiredAudiobook(deps, { grabId })).status).toBe("review");
    const resumed = await importAcquiredAudiobook(deps, { grabId, sourceRoot: root });
    expect(resumed.status, resumed.reason ?? "").toBe("imported");
    expect(resumed.planId).toBe(before.intent.plan_id);
    expect((await retained()).plans).toHaveLength(1);
    expect(probeCalls).toBe(1);
  });
  it("recovers completed-journal metadata without a download mapping or reprobe", async () => {
    const grant = deps.authorizeMetadata;
    deps.authorizeMetadata = async (trx) => {
      if (
        await (trx ?? db)
          .selectFrom("import_plans")
          .select("id")
          .where("status", "=", "completed")
          .executeTakeFirst()
      )
        return null;
      return grant(trx);
    };
    expect((await run()).status).toBe("review");
    const before = await retained();
    expect(before.plans).toHaveLength(1);
    expect(before.plans[0]!.status).toBe("completed");
    deps.authorizeMetadata = grant;
    const result = await importAcquiredAudiobook(deps, { grabId });
    expect(result.status, result.reason ?? "").toBe("imported");
    expect(result.planId).toBe(before.intent.plan_id);
    expect(probeCalls).toBe(1);
    expect((await retained()).plans).toHaveLength(1);
  });
  it("announces a resumed import's completion through the domain import registry, once", async () => {
    const grant = deps.authorizeMetadata;
    deps.authorizeMetadata = async (trx) => {
      if (
        await (trx ?? db)
          .selectFrom("import_plans")
          .select("id")
          .where("status", "=", "completed")
          .executeTakeFirst()
      )
        return null;
      return grant(trx);
    };
    expect((await run()).status).toBe("review");
    deps.authorizeMetadata = grant;
    const appended: { type: string; options: Record<string, unknown> }[] = [];
    const registry = createAcquisitionImportRegistry(
      {
        db,
        events: {
          append: async (type: string, options: Record<string, unknown> = {}) => {
            appended.push({ type, options });
            return {} as never;
          },
        },
        libraryRoots: { movie: tmp, series: tmp, audiobook: library },
        importPolicy: deps.importPolicy,
        filesystemWriteCapability: async () => mintTestCapability("FILESYSTEM_WRITE"),
        audiobookImportMetadataCapability: deps.authorizeMetadata,
        audiobookProbeRunner: probe,
        resolveAudiobookIntent: deps.resolveCurrent,
      } as never,
      { isSeedingSource: async () => false, markGrabFailed: async () => undefined, payloadFiles: async () => [] }
    );
    const grab = await db.selectFrom("grabs").selectAll().where("id", "=", grabId).executeTakeFirstOrThrow();
    const preflight = () =>
      registry.forResource(grab.resource_ref!)!.ports.preflight!({
        grab: grab as never,
        opts: { jobId: "resume-job", assertActive: async () => undefined },
      });
    const resumed = await preflight();
    expect(resumed.kind).toBe("result");
    expect(resumed.kind === "result" && resumed.result.status).toBe("imported");
    const completed = appended.filter((event) => event.type === "import.completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]!.options).toMatchObject({
      correlationId: grab.correlation_id,
      resourceRef: `audiobook-edition:${editionId}`,
      payload: { grabId, resumed: true, importedFiles: [expect.any(String)] },
    });
    // a replayed job finds the import already finished: no second announcement
    expect((await preflight()).kind).toBe("result");
    expect(appended.filter((event) => event.type === "import.completed")).toHaveLength(1);
  });
  it("rolls final child completion and grab import back together, then recovers the same completed fulfillment", async () => {
    if (name === "postgres") {
      await sql
        .raw(
          `create function refuse_audio_completion() returns trigger language plpgsql as $$
      begin raise exception 'synthetic completion refusal'; end; $$`
        )
        .execute(db);
      await sql
        .raw(
          `create trigger refuse_audio_completion before update on audiobook_acquisition_intents
      for each row when (new.status = 'completed') execute function refuse_audio_completion()`
        )
        .execute(db);
    } else {
      await sql
        .raw(
          `create trigger refuse_audio_completion before update on audiobook_acquisition_intents
      when new.status = 'completed' begin select raise(abort, 'synthetic completion refusal'); end`
        )
        .execute(db);
    }
    const first = await run();
    expect(first.status).toBe("review");
    const before = await retained();
    expect(before.intent.status).toBe("journaled");
    expect(before.grab.status).toBe("completed");
    expect(before.plans[0]!.status).toBe("completed");
    await sql
      .raw(
        name === "postgres"
          ? "drop trigger refuse_audio_completion on audiobook_acquisition_intents"
          : "drop trigger refuse_audio_completion"
      )
      .execute(db);
    const recovered = await importAcquiredAudiobook(deps, { grabId });
    expect(recovered.status, recovered.reason ?? "").toBe("imported");
    expect(recovered.planId).toBe(before.intent.plan_id);
    expect((await retained()).plans).toHaveLength(1);
    expect(probeCalls).toBe(1);
  });
  it("rolls V2 completion back when desired authority is revoked inside the final transaction", async () => {
    await desiredFixture(true);
    let allowed = true;
    deps.verifyAudiobookDesiredScope = async () => allowed;
    deps.onImported = async () => {
      allowed = false;
    };
    const first = await run();
    expect(first.status).toBe("review");
    const before = await retained();
    expect(before.intent.status).toBe("journaled");
    expect(before.grab.status).toBe("completed");
    expect(before.plans).toHaveLength(1);
    expect(before.plans[0]!.status).toBe("completed");
    allowed = true;
    delete deps.onImported;
    const resumed = await importAcquiredAudiobook(deps, { grabId });
    expect(resumed.status, resumed.reason ?? "").toBe("imported");
    expect(resumed.planId).toBe(before.intent.plan_id);
    expect((await retained()).plans).toHaveLength(1);
    expect(probeCalls).toBe(1);
  });
  it("preserves the injected per-effect migration target guard", async () => {
    const verifier = vi.fn(async () => false);
    deps.verifyTarget = verifier;
    expect((await run()).status).not.toBe("imported");
    expect(verifier).toHaveBeenCalled();
    expect((await retained()).grab.status).toBe("completed");
    expect(await readFile(file, "utf8")).toBe("Synthetic preserved audio source");
  });
  it.each(["material", "policy", "root", "Observe", "lease"] as const)(
    "refuses %s drift during a filesystem grant before effects",
    async (change) => {
      deps.authorizeWrite = async () => {
        if (change === "material")
          await db
            .updateTable("audiobook_editions")
            .set({ publisher: "Late publisher" })
            .where("identity_id", "=", editionId)
            .execute();
        if (change === "policy") policy = { ...policy, minFormatScore: 42 };
        if (change === "root") deps.expectedLibraryRoot = path.join(tmp, "changed-root");
        if (change === "Observe") metadata = false;
        if (change === "lease") active = false;
        return mintTestCapability("FILESYSTEM_WRITE");
      };
      expect((await run()).status).toBe("review");
      await assertUnplaced();
    }
  );
  it.skipIf(name !== "postgres")(
    "checks V2 desired scope on borrowed RC metadata phases and stops readonly drift without resolving RR policy there",
    async () => {
      await desiredFixture(true);
      const resolve = deps.resolveCurrent,
        grant = deps.authorizeMetadata;
      let allowed = true;
      const checked: string[] = [],
        resolved: string[] = [];
      deps.verifyAudiobookDesiredScope = async (trx) => {
        const isolation = (
          await sql<{ transaction_isolation: string }>`show transaction_isolation`.execute(trx)
        ).rows[0]!.transaction_isolation;
        checked.push(isolation);
        return allowed;
      };
      deps.resolveCurrent = async (trx, ref, original) => {
        resolved.push(
          (await sql<{ transaction_isolation: string }>`show transaction_isolation`.execute(trx))
            .rows[0]!.transaction_isolation
        );
        return resolve(trx, ref, original);
      };
      deps.authorizeMetadata = async (trx) => {
        const result = await grant(trx);
        const isolation = (
          await sql<{ transaction_isolation: string }>`show transaction_isolation`.execute(trx!)
        ).rows[0]!.transaction_isolation;
        if (isolation === "read committed") allowed = false;
        return result;
      };
      const result = await run();
      expect(result.status, result.reason ?? "").toBe("review");
      expect(checked).toContain("read committed");
      expect(new Set(resolved)).toEqual(new Set(["repeatable read"]));
      expect(await db.selectFrom("audiobook_representations").select("id").execute()).toEqual([]);
    }
  );
  it.skipIf(name !== "postgres")(
    "resolves full context only at RR while FUF metadata grants use their owning RC connection",
    async () => {
      const resolve = deps.resolveCurrent,
        grant = deps.authorizeMetadata;
      const granted: string[] = [],
        resolved: string[] = [];
      deps.resolveCurrent = async (trx, ref) => {
        resolved.push(
          (await sql<{ transaction_isolation: string }>`show transaction_isolation`.execute(trx))
            .rows[0]!.transaction_isolation
        );
        return resolve(trx, ref);
      };
      deps.authorizeMetadata = async (trx) => {
        expect(trx?.isTransaction).toBe(true);
        granted.push(
          (await sql<{ transaction_isolation: string }>`show transaction_isolation`.execute(trx!))
            .rows[0]!.transaction_isolation
        );
        return grant(trx);
      };
      const result = await run();
      expect(result.status, result.reason ?? "").toBe("imported");
      expect(new Set(resolved)).toEqual(new Set(["repeatable read"]));
      expect(granted).toContain("read committed");
      expect(granted).toContain("repeatable read");
    }
  );
});
