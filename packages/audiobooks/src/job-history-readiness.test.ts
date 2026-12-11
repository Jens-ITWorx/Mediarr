import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { nowIso, sql, type Db } from "@mediarr/database";
import { createPostgresTestDb, createSqliteTestDb } from "@mediarr/database/testing";
import { hasAudiobookJobHistory, inspectAudiobookJobsForReadiness } from "./job-history.js";
import { AudiobookImport } from "./pipeline.js";
import { generateM4B } from "./m4b.js";

const dialects = ["sqlite", "postgres"] as const;
const contexts: Array<Awaited<ReturnType<typeof createSqliteTestDb>>> = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.cleanup();
});

describe.each(dialects)("bounded Audiobook job readiness (%s)", (dialect) => {
  const focused = it.skipIf(dialect === "postgres" && !process.env["TEST_POSTGRES_URL"]);
  async function fixture() {
    const ctx = dialect === "sqlite" ? await createSqliteTestDb() : await createPostgresTestDb();
    if (!ctx) throw new Error("Requested PostgreSQL fixture is unavailable");
    contexts.push(ctx);
    return ctx.handle.db;
  }
  async function job(
    db: Db,
    type: string,
    payload: string,
    result: string | null,
    resource: string | null = null
  ) {
    await db
      .insertInto("jobs")
      .values({
        id: randomUUID(),
        type,
        payload,
        result,
        resource_ref: resource,
        status: "succeeded",
        priority: 0,
        attempt: 0,
        execution_generation: 0,
        max_attempts: 3,
        backoff_base_ms: 1000,
        run_at: nowIso(),
        queued_at: nowIso(),
        cancel_requested: 0,
        correlation_id: randomUUID(),
      })
      .execute();
  }

  focused(
    "never filters malformed or duplicate 36-character scopes as proven unrelated history",
    async () => {
      const db = await fixture(),
        editionId = randomUUID(),
        other = randomUUID();
      for (const payload of [
        JSON.stringify({ editionId: "x".repeat(36) }),
        JSON.stringify({ editionId: other.replaceAll("-", "x") }),
        `{"editionId":"${other}","editionId":"${editionId}"}`,
        `{"editionId":"${other}","editionId":"${other}"}`,
      ]) {
        await db.deleteFrom("jobs").execute();
        await job(db, "audiobooks.import", payload, null);
        await db.updateTable("jobs").set({ status: "running" }).execute();
        const evidence = await inspectAudiobookJobsForReadiness(db, editionId);
        expect(evidence.blockers).toContain("job_scope_unknown");
        expect(evidence.evidence).toHaveLength(1);
        expect(await hasAudiobookJobHistory(db, editionId)).toBe(true);
      }
      await db.deleteFrom("jobs").execute();
      await job(db, "audiobooks.import", JSON.stringify({ editionId: other }), null);
      expect((await inspectAudiobookJobsForReadiness(db, editionId)).evidence).toEqual([]);
      expect(await hasAudiobookJobHistory(db, editionId)).toBe(false);

      await db.deleteFrom("jobs").execute();
      await job(
        db,
        "audiobooks.import",
        JSON.stringify({ editionId: editionId.toUpperCase() }),
        null
      );
      await db.updateTable("jobs").set({ status: "running" }).execute();
      expect((await inspectAudiobookJobsForReadiness(db, editionId)).blockers).toContain(
        "job_active"
      );
    }
  );

  focused(
    "accepts exact nonmaterial results emitted before import or M4B journal admission",
    async () => {
      const db = await fixture(),
        editionId = randomUUID();
      const rejected = await new AudiobookImport(db, {
        libraryRoot: "/synthetic/audio",
        importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
      }).importRepresentation(editionId, { sourceFiles: [] });
      expect(rejected.status).toBe("rejected");
      const generated = await generateM4B({
        sourceFiles: ["/synthetic/audio/source.mp3"],
        sourceRepresentationId: randomUUID(),
        outputPath: "/synthetic/staging/output.m4b",
        stagingDir: "/synthetic/staging",
        chapters: [],
        expectedDurationSeconds: -1,
        ffmpeg: async () => {
          throw new Error("Rejected recipe must not invoke ffmpeg");
        },
      });
      expect(generated.status).toBe("validation-failed");
      // AudiobookTransform.toM4B projects this exact pre-commit generateM4B failure envelope.
      const validationFailed = {
        status: "validation-failed",
        representationId: null,
        file: null,
        provenance: generated.provenance,
        reason: generated.reason,
      };
      for (const [type, result] of [
        ["audiobooks.import", rejected],
        ["audiobooks.m4b", validationFailed],
      ] as const) {
        for (const resource of [null, `audiobook-edition:${editionId}`]) {
          await db.deleteFrom("jobs").execute();
          await job(db, type, JSON.stringify({ editionId }), JSON.stringify(result), resource);
          const evidence = await inspectAudiobookJobsForReadiness(db, editionId);
          expect(evidence.blockers).toEqual([]);
          expect(evidence.matchingSucceededJobs).toBe(1);
          expect(evidence.evidence[0]).toMatchObject({
            nonMaterial: true,
            resultRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
          });
          expect(await hasAudiobookJobHistory(db, editionId)).toBe(true);
        }
      }
    }
  );

  focused("keeps partial, forged, unknown and malformed completion evidence closed", async () => {
    const db = await fixture(),
      editionId = randomUUID();
    const rejected = {
      status: "rejected",
      representationId: null,
      files: [],
      chapterCount: 0,
      reason: "edition not found",
    };
    const failed = {
      status: "validation-failed",
      representationId: null,
      file: null,
      provenance: {
        sourceFiles: ["/source.mp3"],
        sourceRepresentationId: randomUUID(),
        tool: "ffmpeg",
        toolVersion: null,
        options: [],
        timestamp: nowIso(),
        outputChecksum: null,
        chapterSource: "none",
      },
      reason: "expected source duration is invalid",
    };
    const cases: Array<[string, string]> = [
      ["audiobooks.import", JSON.stringify({ ...rejected, reason: "journaled import failed" })],
      ["audiobooks.import", JSON.stringify({ ...rejected, status: "review" })],
      [
        "audiobooks.import",
        JSON.stringify({ ...rejected, status: "completed", fulfillmentPlanId: randomUUID() }),
      ],
      ["audiobooks.import", JSON.stringify({ ...rejected, reason: "unrecognized rejection" })],
      ["audiobooks.import", JSON.stringify({ ...rejected, files: ["/placed.mp3"] })],
      ["audiobooks.import", JSON.stringify({ ...rejected, representationId: randomUUID() })],
      ["audiobooks.import", JSON.stringify({ ...rejected, fulfillmentPlanId: randomUUID() })],
      ["audiobooks.import", JSON.stringify({ ...rejected, reconciliationRequired: [] })],
      ["audiobooks.import", JSON.stringify({ ...rejected, chapterCount: 1 })],
      ["audiobooks.import", `{"status":"imported",${JSON.stringify(rejected).slice(1)}`],
      ["audiobooks.import", JSON.stringify({ ...rejected, reason: "x".repeat(16385) })],
      ["audiobooks.import", "not-json"],
      ["audiobooks.m4b", JSON.stringify({ ...failed, status: "generated" })],
      ["audiobooks.m4b", JSON.stringify({ ...failed, provenance: null })],
      [
        "audiobooks.m4b",
        JSON.stringify({
          ...failed,
          provenance: { ...failed.provenance, chapterSource: ["none"] },
        }),
      ],
      ["audiobooks.m4b", JSON.stringify({ ...failed, file: "/placed.m4b" })],
      ["audiobooks.m4b", JSON.stringify({ ...failed, fulfillmentPlanId: randomUUID() })],
      [
        "audiobooks.m4b",
        JSON.stringify({
          ...failed,
          reconciliationRequired: [{ path: "/source.mp3", reason: "pending" }],
        }),
      ],
      [
        "audiobooks.m4b",
        JSON.stringify({
          ...failed,
          provenance: { ...failed.provenance, outputChecksum: "a".repeat(64) },
        }),
      ],
      [
        "audiobooks.m4b",
        JSON.stringify(failed).replace(
          '"outputChecksum":null',
          '"outputChecksum":"' + "a".repeat(64) + '","outputChecksum":null'
        ),
      ],
    ];
    for (const [type, result] of cases) {
      await db.deleteFrom("jobs").execute();
      await job(db, type, JSON.stringify({ editionId }), result);
      const evidence = await inspectAudiobookJobsForReadiness(db, editionId);
      expect(evidence.blockers, result.slice(0, 250)).toContain("job_completion_uncorrelated");
      expect(evidence.evidence[0]).not.toMatchObject({ nonMaterial: true });
    }
  });

  it.skipIf(dialect === "postgres" && !process.env["TEST_POSTGRES_URL"])(
    "distinguishes known settled scope from unknown Audio job scope without changing pristine history",
    async () => {
      const ctx = dialect === "sqlite" ? await createSqliteTestDb() : await createPostgresTestDb();
      if (!ctx) return;
      contexts.push(ctx);
      const db: Db = ctx.handle.db;
      const editionId = randomUUID();
      await sql`insert into jobs (id, type, payload, status, priority, attempt, max_attempts,
        backoff_base_ms, run_at, queued_at, cancel_requested, correlation_id, resource_ref)
        values (${randomUUID()}, 'audiobooks.import', ${JSON.stringify({ editionId })},
          'succeeded', 0, 0, 3, 1000, ${nowIso()}, ${nowIso()}, 0, ${randomUUID()}, null),
          (${randomUUID()}, 'audiobooks.future', '{}', 'succeeded', 0, 0, 3, 1000,
          ${nowIso()}, ${nowIso()}, 0, ${randomUUID()}, null)`.execute(db);

      expect(await hasAudiobookJobHistory(db, editionId)).toBe(true);
      const result = await inspectAudiobookJobsForReadiness(db, editionId);
      expect(result.blockers).toContain("job_scope_unknown");
      expect(result.matchingSucceededJobs).toBe(1);
      expect(JSON.stringify(result)).not.toContain("sourceFiles");
    }
  );

  it.skipIf(dialect === "postgres" && !process.env["TEST_POSTGRES_URL"])(
    "reports matching active jobs and retains a finite page budget",
    async () => {
      const ctx = dialect === "sqlite" ? await createSqliteTestDb() : await createPostgresTestDb();
      if (!ctx) return;
      contexts.push(ctx);
      const db: Db = ctx.handle.db;
      const editionId = randomUUID();
      for (let i = 0; i < 18; i++)
        await sql`insert into jobs (id, type, payload, status, priority, attempt, max_attempts,
          backoff_base_ms, run_at, queued_at, cancel_requested, correlation_id)
          values (${`audio-${String(i).padStart(3, "0")}`}, 'audiobooks.import',
            ${JSON.stringify({ editionId })}, 'running', 0, 0, 3, 1000, ${nowIso()},
            ${nowIso()}, 0, ${randomUUID()})`.execute(db);
      const result = await inspectAudiobookJobsForReadiness(db, editionId);
      expect(result.blockers).toContain("job_active");
      expect(result.evidence).toHaveLength(18);
      expect(await hasAudiobookJobHistory(db, editionId)).toBe(true);
    }
  );

  it.skipIf(dialect === "postgres" && !process.env["TEST_POSTGRES_URL"])(
    "filters more than 512 provably unrelated jobs before the finite scan and finds later target activity",
    async () => {
      const ctx = dialect === "sqlite" ? await createSqliteTestDb() : await createPostgresTestDb();
      if (!ctx) return;
      contexts.push(ctx);
      const db: Db = ctx.handle.db;
      const editionId = randomUUID();
      const unrelatedEditionId = randomUUID();
      await sql`insert into jobs (id, type, payload, result, status, priority, attempt, max_attempts,
        backoff_base_ms, run_at, queued_at, cancel_requested, correlation_id)
        values ('a-settled-target', 'audiobooks.import', ${JSON.stringify({ editionId })},
          ${JSON.stringify({ fulfillmentPlanId: randomUUID() })}, 'succeeded',
          0, 0, 3, 1000, ${nowIso()}, ${nowIso()}, 0, ${randomUUID()})`.execute(db);
      for (let i = 0; i < 520; i++)
        await sql`insert into jobs (id, type, payload, status, priority, attempt, max_attempts,
          backoff_base_ms, run_at, queued_at, cancel_requested, correlation_id)
          values (${`unrelated-${String(i).padStart(4, "0")}`}, 'audiobooks.import',
            ${JSON.stringify({ editionId: unrelatedEditionId })}, 'succeeded',
            0, 0, 3, 1000, ${nowIso()}, ${nowIso()}, 0, ${randomUUID()})`.execute(db);

      const settled = await inspectAudiobookJobsForReadiness(db, editionId);
      expect(settled.blockers).toEqual([]);
      expect(settled.matchingSucceededJobs).toBe(1);
      expect(settled.evidence.map((row) => row.id)).toEqual(["a-settled-target"]);

      await sql`insert into jobs (id, type, payload, status, priority, attempt, max_attempts,
        backoff_base_ms, run_at, queued_at, cancel_requested, correlation_id)
        values ('z-active-target', 'audiobooks.m4b', ${JSON.stringify({ editionId })},
          'running', 0, 0, 3, 1000, ${nowIso()}, ${nowIso()}, 0, ${randomUUID()})`.execute(db);
      const active = await inspectAudiobookJobsForReadiness(db, editionId);
      expect(active.blockers).toContain("job_active");
      expect(active.evidence.map((row) => row.id)).toEqual(["a-settled-target", "z-active-target"]);
      expect(await hasAudiobookJobHistory(db, editionId)).toBe(true);
    }
  );
});
