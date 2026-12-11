import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository, MovieRepresentationRepository } from "@mediarr/domain";
import { AdultRepository } from "@mediarr/adult";
import { mediaIntegritySourceSnapshot } from "@mediarr/storage";
import { observeFullContentReads } from "../../../packages/storage/src/fsops.js";
import {
  createDuplicateAssessmentSchema,
  reviewDuplicateAssessmentSchema,
  type DuplicatePairReviewView,
  type DuplicateAssessmentRequest,
  type DuplicateAssessmentClassification,
  type DuplicateAssessmentReason,
} from "@mediarr/contracts/requests/integrityDuplicateAssessments";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { IntegrityDuplicateAssessmentService } from "./services/integrityDuplicateAssessments.js";
import { setAdultEnabled } from "./services/adultScope.js";

const FINGERPRINT = "ab".repeat(32);
let app: FastifyInstance,
  dbCtx: TestDbContext,
  runtime: Runtime,
  tmp: string,
  library: string,
  cookie: string,
  actorId: string;
const prefix = "/api/v1/integrity/duplicate-assessments";
async function api(method: "GET" | "POST", url: string, payload?: Record<string, unknown>) {
  return app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });
}
async function candidate() {
  const response = await api("GET", `${prefix}/candidates`);
  expect(response.statusCode, response.body).toBe(200);
  return response.json().pairs[0];
}
function reviewBody(
  pair: DuplicatePairReviewView,
  expectedGeneration: number | null = null,
  classification: DuplicateAssessmentClassification = "keep_distinct",
  reasonCode: DuplicateAssessmentReason = "intentional_separate_copy"
): DuplicateAssessmentRequest {
  return {
    assetIds: pair.assetIds,
    evidenceRevision: pair.evidenceRevision,
    expectedGeneration,
    classification,
    reasonCode,
    requestId: randomUUID(),
  };
}

async function seedCandidate(fileName: string, contents = "owned duplicate fixture bytes") {
  const file = path.join(library, fileName);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contents);
  const source = await mediaIntegritySourceSnapshot(file);
  const now = nowIso();
  const assetId = randomUUID();
  const physicalFileId = randomUUID();
  await dbCtx.handle.db
    .insertInto("file_assets")
    .values({
      id: assetId,
      path: file,
      size_bytes: source.sizeBytes,
      mtime: source.mtime,
      media_info: JSON.stringify({
        container: "matroska",
        durationSeconds: 120,
        audio: [{ codec: "flac", channels: 2, language: "en" }],
        integrity: {
          schemaVersion: 1,
          contractVersion: "media-integrity-v1",
          capturedAt: now,
          source,
          tool: { name: "ffmpeg", status: "available", version: "fixture" },
          evidence: {
            status: "healthy",
            corruptionChecked: true,
            diagnostics: [],
            audioFingerprint: {
              status: "available",
              algorithm: "pcm-s16le-mono-16000-sha256",
              value: FINGERPRINT,
              diagnostics: [],
            },
            checkedAt: now,
          },
        },
      }),
      discovered_at: now,
      verified_at: now,
      missing_since: null,
      created_at: now,
      updated_at: now,
      device_id: source.deviceId,
      inode: source.inode,
      link_count: source.linkCount,
      quick_hash: source.quickHash,
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  await dbCtx.handle.db
    .insertInto("physical_files")
    .values({
      id: physicalFileId,
      device_id: source.deviceId,
      inode: source.inode,
      size_bytes: source.sizeBytes,
      link_count: source.linkCount,
      sample_hash: null,
      first_seen_at: now,
      last_seen_at: now,
    })
    .execute();
  await dbCtx.handle.db
    .insertInto("ownership_claims")
    .values({
      id: randomUUID(),
      physical_file_id: physicalFileId,
      owner_kind: "library",
      owner_ref: assetId,
      path: file,
      active: 1,
      created_at: now,
      removed_at: null,
    })
    .execute();
  return { assetId, file };
}

for (const dialect of await testDialects())
  describe(`advisory duplicate assessments [${dialect.name}]`, () => {
    beforeEach(async () => {
      tmp = mkdtempSync(path.join(tmpdir(), "mediarr-pair-assessment-"));
      library = path.join(tmp, "library");
      mkdirSync(library);
      dbCtx = await dialect.create();
      runtime = createRuntime(dbCtx.handle.db, {
        dataDir: tmp,
        libraryRoots: { movie: library, series: library },
      });
      app = await buildApp({
        config: loadConfig({
          MEDIARR_ENV: "test",
          MEDIARR_DATA_DIR: tmp,
          MEDIARR_LOG_LEVEL: "error",
        }),
        dbHandle: dbCtx.handle,
        runtime,
        webDistDir: path.join(tmp, "no-dist"),
      });
      await app.ready();
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" },
      });
      cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
      actorId = (await dbCtx.handle.db.selectFrom("users").select("id").executeTakeFirstOrThrow())
        .id;
    });
    afterEach(async () => {
      await runtime.stop();
      await app.close();
      await dbCtx.cleanup();
      rmSync(tmp, { recursive: true, force: true });
    });
    async function adult(assetId: string) {
      const db = dbCtx.handle.db;
      const id = await new AdultRepository(db).createItem({
        kind: "scene",
        title: "Owned private fixture",
      });
      await db
        .updateTable("adult_scenes")
        .set({ file_asset_id: assetId })
        .where("identity_id", "=", id)
        .execute();
      return id;
    }
    it("keeps adult-associated audio evidence out of the existing shared audio route", async () => {
      const a = await seedCandidate("private.mka");
      await seedCandidate("visible.mka");
      await adult(a.assetId);
      const result = await api("GET", "/api/v1/integrity/audio-duplicates");
      expect(result.statusCode).toBe(200);
      expect(result.body).not.toContain(a.assetId);
      expect(result.body).not.toContain("private.mka");
    });
    it("strictly validates pair, decision reason, generation and unknown fields", () => {
      const body = {
        assetIds: [randomUUID(), randomUUID()],
        evidenceRevision: "a".repeat(64),
        expectedGeneration: null,
        classification: "keep_distinct",
        reasonCode: "different_edition",
        requestId: randomUUID(),
      };
      expect(createDuplicateAssessmentSchema.safeParse(body).success).toBe(true);
      expect(
        createDuplicateAssessmentSchema.safeParse({
          ...body,
          reasonCode: "possible_redundant_copy",
        }).success
      ).toBe(false);
      expect(
        createDuplicateAssessmentSchema.safeParse({
          ...body,
          assetIds: [body.assetIds[0], body.assetIds[0]],
        }).success
      ).toBe(false);
      expect(
        createDuplicateAssessmentSchema.safeParse({ ...body, note: "/owner/secret" }).success
      ).toBe(false);
      expect(reviewDuplicateAssessmentSchema.safeParse(body).success).toBe(false);
      expect(
        createDuplicateAssessmentSchema.safeParse({
          ...body,
          classification: "reopened",
          reasonCode: "reopened",
        }).success
      ).toBe(false);
    });
    it("persists an advisory decision, survives reload, reopens with ABA-safe CAS and retains immutable history", async () => {
      const a = await seedCandidate("first.mka"),
        b = await seedCandidate("second.mka");
      const before = [readFileSync(a.file, "utf8"), readFileSync(b.file, "utf8")];
      const pair = await candidate();
      expect(pair.assessment).toBeNull();
      const create = reviewBody(pair);
      const first = await api("POST", prefix, create);
      expect(first.statusCode, first.body).toBe(200);
      const saved = first.json();
      expect(saved).toMatchObject({
        generation: 1,
        current: { classification: "keep_distinct" },
        assessmentApplicability: "recorded_for_this_snapshot",
      });
      await runtime.stop();
      await app.close();
      runtime = createRuntime(dbCtx.handle.db, {
        dataDir: tmp,
        libraryRoots: { movie: library, series: library },
      });
      app = await buildApp({
        config: loadConfig({
          MEDIARR_ENV: "test",
          MEDIARR_DATA_DIR: tmp,
          MEDIARR_LOG_LEVEL: "error",
        }),
        dbHandle: dbCtx.handle,
        runtime,
        webDistDir: path.join(tmp, "no-dist"),
      });
      await app.ready();
      expect((await candidate()).assessment.id).toBe(saved.id);
      const reopen = await api(
        "POST",
        `${prefix}/${saved.id}/review`,
        reviewBody(pair, 1, "reopened", "reopened")
      );
      expect(reopen.statusCode, reopen.body).toBe(200);
      expect(reopen.json().generation).toBe(2);
      const same = await api("POST", `${prefix}/${saved.id}/review`, reviewBody(pair, 2));
      expect(same.statusCode, same.body).toBe(200);
      expect(same.json().generation).toBe(3);
      expect(
        (await api("POST", `${prefix}/${saved.id}/review`, reviewBody(pair, 1))).statusCode
      ).toBe(409);
      const history = await api("GET", `${prefix}/${saved.id}/history?limit=2`);
      expect(
        history.json<{ events: Array<{ generation: number }> }>().events.map((e) => e.generation)
      ).toEqual([3, 2]);
      expect(history.json().nextBeforeGeneration).toBe(2);
      expect(
        (await api("GET", `${prefix}/${saved.id}/history?beforeGeneration=2`))
          .json<{ events: Array<{ generation: number }> }>()
          .events.map((e) => e.generation)
      ).toEqual([1]);
      const replay = await api("POST", prefix, create);
      expect(replay.json().generation).toBe(1);
      expect(replay.json().current.id).toBe(saved.current.id);
      expect(await dbCtx.handle.db.selectFrom("file_operations").select("id").execute()).toEqual(
        []
      );
      expect(await dbCtx.handle.db.selectFrom("jobs").select("id").execute()).toEqual([]);
      expect(
        await dbCtx.handle.db.selectFrom("integrity_duplicate_plans").select("id").execute()
      ).toEqual([]);
      expect([readFileSync(a.file, "utf8"), readFileSync(b.file, "utf8")]).toEqual(before);
      expect(history.body).not.toContain(tmp);
      expect(history.body).not.toContain(FINGERPRINT);
      expect(history.body).not.toContain("evidence_snapshot");
    });
    it("deduplicates retry request identity and rejects conflicting reuse and concurrent stale reviews", async () => {
      await seedCandidate("a.mka");
      await seedCandidate("b.mka");
      const pair = await candidate(),
        body = reviewBody(pair);
      const first = await api("POST", prefix, body);
      expect(first.statusCode, first.body).toBe(200);
      const id = first.json().id;
      expect((await api("POST", prefix, body)).json()).toEqual(first.json());
      expect(
        (await api("POST", prefix, { ...body, reasonCode: "different_edition" })).statusCode
      ).toBe(409);
      const results = await Promise.all([
        api(
          "POST",
          `${prefix}/${id}/review`,
          reviewBody(pair, 1, "unresolved", "conflicting_evidence")
        ),
        api("POST", `${prefix}/${id}/review`, reviewBody(pair, 1)),
      ]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect(
        await dbCtx.handle.db
          .selectFrom("integrity_duplicate_assessment_events")
          .select("id")
          .execute()
      ).toHaveLength(2);
    });
    it("rejects changed source or owner evidence atomically and retains unavailable audit after source loss", async () => {
      const a = await seedCandidate("a.mka");
      await seedCandidate("b.mka");
      const pair = await candidate();
      const saved = await api("POST", prefix, reviewBody(pair));
      const id = saved.json().id;
      writeFileSync(a.file, "changed bytes");
      const stale = await api("POST", `${prefix}/${id}/review`, reviewBody(pair, 1));
      expect(stale.statusCode, stale.body).toBe(409);
      const h = await api("GET", `${prefix}/${id}/history`);
      expect(h.json().assessment).toMatchObject({
        generation: 1,
        assessmentApplicability: "unavailable",
      });
      expect(h.json().events).toHaveLength(1);
      expect(
        (
          await dbCtx.handle.db
            .selectFrom("integrity_duplicate_assessments")
            .select("generation")
            .where("id", "=", id)
            .executeTakeFirstOrThrow()
        ).generation
      ).toBe(1);
    });
    it("allows audit under Observe without byte/domain authority and protects intentional HD/UHD variants", async () => {
      const a = await seedCandidate("hd.mka"),
        b = await seedCandidate("uhd.mka");
      const db = dbCtx.handle.db;
      const movie = await new MovieRepository(db).create({
        title: "Owned duplicate variant fixture",
      });
      const edition = await db
        .selectFrom("movie_editions")
        .select("id")
        .where("movie_identity_id", "=", movie)
        .executeTakeFirstOrThrow();
      const reps = new MovieRepresentationRepository(db);
      const hd = await reps.ensureSlot({
          editionId: edition.id,
          slotKey: "1080p",
          monitored: true,
        }),
        uhd = await reps.ensureSlot({ editionId: edition.id, slotKey: "2160p", monitored: true });
      await reps.attachFile(hd, a.assetId);
      await reps.attachFile(uhd, b.assetId);
      const pair = await candidate();
      expect(pair.declaredConstraints).toEqual(["distinct_declared_variant"]);
      await db
        .insertInto("app_settings")
        .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
        .onConflict((c) => c.column("key").doUpdateSet({ value: "1" }))
        .execute();
      const response = await api(
        "POST",
        prefix,
        reviewBody(pair, null, "review_redundant_copy", "possible_redundant_copy")
      );
      expect(response.statusCode, response.body).toBe(200);
      const old = await api("GET", "/api/v1/integrity/audio-duplicates");
      const cluster = old.json().clusters[0];
      const plan = await api("POST", "/api/v1/integrity/audio-duplicates/plans", {
        clusterId: cluster.id,
        canonicalAssetId: a.assetId,
      });
      expect(plan.statusCode, plan.body).toBe(200);
      expect(
        plan
          .json<{ actions: Array<{ kind: string }> }>()
          .actions.some((x) => x.kind === "preserve-variant")
      ).toBe(true);
      expect(await db.selectFrom("file_operations").select("id").execute()).toEqual([]);
      expect(await db.selectFrom("jobs").select("id").execute()).toEqual([]);
    });
    it("hides mixed adult pairs and retains private audit scope after adult mapping removal", async () => {
      const a = await seedCandidate("private.mka");
      await seedCandidate("public.mka");
      const privateId = await adult(a.assetId);
      expect((await api("GET", `${prefix}/candidates`)).json().pairs).toEqual([]);
      await dbCtx.handle.db
        .insertInto("user_permissions")
        .values({
          user_id: actorId,
          permission: "adult",
          granted_at: nowIso(),
          granted_by: actorId,
        })
        .execute();
      await setAdultEnabled(dbCtx.handle.db, true);
      const pair = await candidate();
      expect(pair).toBeDefined();
      const saved = await api("POST", prefix, reviewBody(pair));
      expect(saved.statusCode, saved.body).toBe(200);
      const id = saved.json().id;
      await dbCtx.handle.db
        .updateTable("adult_scenes")
        .set({ file_asset_id: null })
        .where("identity_id", "=", privateId)
        .execute();
      await dbCtx.handle.db.deleteFrom("user_permissions").where("user_id", "=", actorId).execute();
      expect((await api("GET", `${prefix}/${id}/history`)).statusCode).toBe(404);
      expect((await api("GET", prefix)).json()).toEqual({ assessments: [], nextCursor: null });
      expect((await api("GET", `${prefix}/candidates`)).json().pairs).toEqual([]);
    });
    it("rolls back both head and event when final authorization is revoked", async () => {
      await seedCandidate("a.mka");
      await seedCandidate("b.mka");
      const pair = await candidate();
      let writes = 0;
      const service = new IntegrityDuplicateAssessmentService(
        dbCtx.handle.db,
        () => runtime.workbench.roots(),
        {
          authorize: async () => {
            if (++writes === 2) throw Error("fixture revoked authority");
          },
          adultAllowed: async () => false,
          visible: async () => true,
          privateEvidence: async () => false,
        }
      );
      await expect(service.review(reviewBody(pair), actorId)).rejects.toThrow(
        "fixture revoked authority"
      );
      expect(
        await dbCtx.handle.db.selectFrom("integrity_duplicate_assessments").selectAll().execute()
      ).toEqual([]);
      expect(
        await dbCtx.handle.db
          .selectFrom("integrity_duplicate_assessment_events")
          .selectAll()
          .execute()
      ).toEqual([]);
    });
    it("rejects reopening a pair without any prior assessment in both route and service", async () => {
      await seedCandidate("a.mka");
      await seedCandidate("b.mka");
      const pair = await candidate();
      const body = reviewBody(pair, null, "reopened", "reopened");
      expect((await api("POST", prefix, body)).statusCode).toBe(400);
      const service = new IntegrityDuplicateAssessmentService(
        dbCtx.handle.db,
        () => runtime.workbench.roots(),
        {
          authorize: async () => {},
          adultAllowed: async () => false,
          visible: async () => true,
          privateEvidence: async () => false,
        }
      );
      await expect(service.review(body, actorId)).rejects.toMatchObject({
        statusCode: 409,
        details: { reasonCode: "invalid-decision" },
      });
      expect(
        await dbCtx.handle.db.selectFrom("integrity_duplicate_assessments").selectAll().execute()
      ).toEqual([]);
      expect(
        await dbCtx.handle.db
          .selectFrom("integrity_duplicate_assessment_events")
          .selectAll()
          .execute()
      ).toEqual([]);
    });
    it("hides a formerly public assessment when an unavailable member now points inside the private root", async () => {
      const a = await seedCandidate("a.mka");
      await seedCandidate("b.mka");
      const pair = await candidate();
      const saved = await api("POST", prefix, reviewBody(pair));
      expect(saved.statusCode, saved.body).toBe(200);
      const id = saved.json().id;
      const privateRoot = runtime.workbench.roots().find((root) => root.domain === "adult")!;
      await dbCtx.handle.db
        .updateTable("file_assets")
        .set({ path: path.join(privateRoot.path, "private-unavailable.mka") })
        .where("id", "=", a.assetId)
        .execute();
      expect((await api("GET", `${prefix}/${id}/history`)).statusCode).toBe(404);
      const list = await api("GET", `${prefix}?limit=1`);
      expect(list.statusCode, list.body).toBe(200);
      expect(list.json()).toEqual({ assessments: [], nextCursor: null });
      expect(list.body).not.toContain(id);
    });
    it("hides existing audio plans and rejects all hidden plan operations after an adult association", async () => {
      const a = await seedCandidate("a.mka"),
        b = await seedCandidate("b.mka");
      const listed = await api("GET", "/api/v1/integrity/audio-duplicates");
      const created = await api("POST", "/api/v1/integrity/audio-duplicates/plans", {
        clusterId: listed.json().clusters[0].id,
        canonicalAssetId: a.assetId,
      });
      expect(created.statusCode, created.body).toBe(200);
      const id = created.json().id;
      await adult(a.assetId);
      expect((await api("GET", "/api/v1/integrity/audio-duplicates/plans")).json().plans).toEqual(
        []
      );
      for (const suffix of ["", "/remediations"])
        expect(
          (await api("GET", `/api/v1/integrity/audio-duplicates/plans/${id}${suffix}`)).statusCode
        ).toBe(404);
      for (const suffix of ["approve", "revalidate"])
        expect(
          (await api("POST", `/api/v1/integrity/audio-duplicates/plans/${id}/${suffix}`, {}))
            .statusCode
        ).toBe(404);
      expect(
        (
          await api("POST", `/api/v1/integrity/audio-duplicates/plans/${id}/remediations`, {
            duplicateAssetId: b.assetId,
          })
        ).statusCode
      ).toBe(404);
      expect(await dbCtx.handle.db.selectFrom("file_operations").select("id").execute()).toEqual(
        []
      );
    });
    it("rechecks actual adult permission after async hashing before consuming a reviewed audio duplicate", async () => {
      const a = await seedCandidate("a.mka"),
        b = await seedCandidate("b.mka");
      await adult(a.assetId);
      const db = dbCtx.handle.db;
      await db
        .insertInto("user_permissions")
        .values({
          user_id: actorId,
          permission: "adult",
          granted_by: actorId,
          granted_at: nowIso(),
        })
        .execute();
      await setAdultEnabled(db, true);
      const listed = await api("GET", "/api/v1/integrity/audio-duplicates");
      const created = await api("POST", "/api/v1/integrity/audio-duplicates/plans", {
        clusterId: listed.json().clusters[0].id,
        canonicalAssetId: a.assetId,
      });
      const id = created.json().id;
      expect(
        (await api("POST", `/api/v1/integrity/audio-duplicates/plans/${id}/approve`, {})).statusCode
      ).toBe(200);
      const prepared = await api(
        "POST",
        `/api/v1/integrity/audio-duplicates/plans/${id}/remediations`,
        { duplicateAssetId: b.assetId }
      );
      expect(prepared.statusCode, prepared.body).toBe(200);
      const original = runtime.effectBroker.require.bind(runtime.effectBroker);
      let checks = 0;
      let revocation: Promise<unknown> | undefined;
      const spy = vi.spyOn(runtime.effectBroker, "require").mockImplementation(async (...args) => {
        if (args[1] === "integrity.duplicate-remediation") checks++;
        if (revocation) await revocation;
        return original(...args);
      });
      observeFullContentReads(() => {
        if (checks === 3 && !revocation)
          revocation = db.deleteFrom("user_permissions").where("user_id", "=", actorId).execute();
      });
      try {
        const response = await api(
          "POST",
          `/api/v1/integrity/audio-duplicates/plans/${id}/remediations/${prepared.json().id}/execute`,
          { revision: prepared.json().revision }
        );
        expect(response.statusCode, response.body).toBe(404);
        expect(revocation).toBeDefined();
        expect(checks).toBe(4);
        expect((await mediaIntegritySourceSnapshot(a.file)).inode).not.toBe(
          (await mediaIntegritySourceSnapshot(b.file)).inode
        );
        expect(readFileSync(b.file, "utf8")).toBe("owned duplicate fixture bytes");
        await db.deleteFrom("adult_scenes").where("file_asset_id", "=", a.assetId).execute();
        const journal = await db
          .selectFrom("import_plans")
          .select("correlation_id")
          .where("id", "=", prepared.json().id)
          .executeTakeFirstOrThrow();
        const markers = await db
          .selectFrom("privacy_correlations")
          .select("correlation_id")
          .where("correlation_id", "in", [id, prepared.json().id, journal.correlation_id!])
          .execute();
        expect(markers).toHaveLength(3);
        expect((await api("GET", "/api/v1/integrity/audio-duplicates/plans")).json().plans).toEqual(
          []
        );
        expect(
          (await api("GET", `/api/v1/integrity/audio-duplicates/plans/${id}/remediations`))
            .statusCode
        ).toBe(404);
      } finally {
        observeFullContentReads();
        spy.mockRestore();
      }
    });
    it("inherits private parent intent into a new byte journal after association GC", async () => {
      const a = await seedCandidate("a.mka"),
        b = await seedCandidate("b.mka");
      const db = dbCtx.handle.db;
      await adult(a.assetId);
      await db
        .insertInto("user_permissions")
        .values({
          user_id: actorId,
          permission: "adult",
          granted_by: actorId,
          granted_at: nowIso(),
        })
        .execute();
      await setAdultEnabled(db, true);
      const listed = await api("GET", "/api/v1/integrity/audio-duplicates");
      const created = await api("POST", "/api/v1/integrity/audio-duplicates/plans", {
        clusterId: listed.json().clusters[0].id,
        canonicalAssetId: a.assetId,
      });
      const id = created.json().id;
      expect(
        (await api("POST", `/api/v1/integrity/audio-duplicates/plans/${id}/approve`, {})).statusCode
      ).toBe(200);
      await db.deleteFrom("adult_scenes").where("file_asset_id", "=", a.assetId).execute();
      const prepared = await api(
        "POST",
        `/api/v1/integrity/audio-duplicates/plans/${id}/remediations`,
        { duplicateAssetId: b.assetId }
      );
      expect(prepared.statusCode, prepared.body).toBe(200);
      expect(
        await db
          .selectFrom("privacy_correlations")
          .select("scope")
          .where("correlation_id", "=", prepared.json().id)
          .executeTakeFirst()
      ).toEqual({ scope: "adult" });
      await db.deleteFrom("user_permissions").where("user_id", "=", actorId).execute();
      expect(
        (
          await api(
            "POST",
            `/api/v1/integrity/audio-duplicates/plans/${id}/remediations/${prepared.json().id}/execute`,
            { revision: prepared.json().revision }
          )
        ).statusCode
      ).toBe(404);
      expect((await mediaIntegritySourceSnapshot(a.file)).inode).not.toBe(
        (await mediaIntegritySourceSnapshot(b.file)).inode
      );
    });
  });
