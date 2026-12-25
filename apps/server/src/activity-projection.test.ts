import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "@mediarr/config";
import { BookRepository, MovieRepository, SeriesRepository } from "@mediarr/domain";
import { capabilityTable } from "@mediarr/download-clients";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { Db, GrabsTable } from "@mediarr/database";
import { ActivityProjection } from "./services/activity-projection.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { buildApp } from "./app.js";
import { createUser } from "./services/users.js";

let ctx: TestDbContext;
let db: Db;
let runtime: Runtime;
let activity: ActivityProjection;

const query = (over: Record<string, unknown> = {}) => ({
  limit: 50,
  order: "desc" as const,
  ...over,
});

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  db = ctx.handle.db;
  runtime = createRuntime(db);
  activity = new ActivityProjection(db, runtime);
});

afterEach(async () => {
  await runtime.stop();
  await ctx.cleanup();
});

async function insertGrab(over: Partial<GrabsTable> = {}): Promise<void> {
  await db
    .insertInto("grabs")
    .values({
      id: over.id ?? "grab-1",
      release_title: over.release_title ?? "Dune.Part.Two.2024.2160p.DV",
      resource_ref: over.resource_ref ?? "movie:movie-1",
      indexer_id: over.indexer_id ?? null,
      download_client_id: over.download_client_id ?? null,
      external_client_job_id: over.external_client_job_id ?? null,
      status: over.status ?? "downloading",
      grabbed_at: over.grabbed_at ?? "2026-08-29T10:00:00.000Z",
      completed_at: over.completed_at ?? null,
      import_plan_id: over.import_plan_id ?? null,
      correlation_id: over.correlation_id ?? "corr-1",
      stall_strikes: over.stall_strikes ?? 0,
      last_progress: over.last_progress ?? null,
      last_progress_at: over.last_progress_at ?? null,
      failure_reason: over.failure_reason ?? null,
      output_path: over.output_path ?? null,
      representation_slot: over.representation_slot ?? "uhd",
      representation_slot_id: over.representation_slot_id ?? "rep-1",
      representation_slot_key: over.representation_slot_key ?? "uhd",
      idempotency_key: over.idempotency_key ?? "movie-1:uhd:release",
    })
    .execute();
}

describe("unified Activity projection", () => {
  async function assignmentEvent(kind: "movie" | "series", payload?: string) {
    const entityId = await (
      kind === "movie" ? new MovieRepository(db) : new SeriesRepository(db)
    ).create({ title: "Assignment history", year: 2026 });
    const row = {
      id: randomUUID(),
      type: `library.${kind}.file-assignment.changed`,
      occurred_at: "2026-08-29T10:00:00.000Z",
      resource_ref: `${kind}:${entityId}`,
      correlation_id: randomUUID(),
      job_id: null,
      payload:
        payload ??
        JSON.stringify({
          previousTargetIds: [randomUUID(), randomUUID()],
          targetIds: [randomUUID()],
          mediaBytesMutated: false,
          reason: "/private/library",
          token: "secret-credential",
        }),
    };
    await db.insertInto("events").values(row).execute();
    return row;
  }

  it.each(["movie", "series"] as const)(
    "projects %s assignment audits only in History and isolates their exact detail",
    async (kind) => {
      const event = await assignmentEvent(kind);
      const jobId = await runtime.engine.enqueue(
        "unrelated.fixture",
        {},
        {
          resourceRef: event.resource_ref,
          correlationId: event.correlation_id,
        }
      );
      await db
        .updateTable("jobs")
        .set({ status: "succeeded", queued_at: event.occurred_at, finished_at: event.occurred_at })
        .where("id", "=", jobId)
        .execute();
      await db
        .insertInto("events")
        .values({
          ...event,
          id: randomUUID(),
          type: "media_truth.failed",
          occurred_at: "2026-08-29T10:01:00.000Z",
          payload: JSON.stringify({ reason: "/unrelated/import/private" }),
        })
        .execute();
      await runtime.attention.raise({
        fingerprint: event.resource_ref,
        kind: "fixture",
        explanation: { what: "w", why: "y", impact: "i", dataSafety: "d", attempted: "a", recommended: "r" },
        severity: "warning",
        title: "Unrelated incident",
        source: "fixture",
        affected: { resourceRef: event.resource_ref },
        actions: ["resolve"],
      });
      const before = await db.selectFrom("events").selectAll().orderBy("id").execute();
      const history = await activity.list("HISTORY", query({ entity: event.resource_ref }));
      expect(history.items.map((item) => item.id).sort()).toEqual(
        [`event:${event.id}`, `job:${jobId}`].sort()
      );
      const item = history.items.find((item) => item.id === `event:${event.id}`)!;
      expect(item).toMatchObject({
        type: event.type,
        bucket: "HISTORY",
        domain: kind,
        entityTitle: "Assignment history (2026)",
        entityRef: event.resource_ref,
        phase: "COMPLETED",
        state: "file_assignments_updated",
        representation: "Representations: 2 to 1",
        completedAt: event.occurred_at,
        attention: false,
        attentionRef: null,
        decisionRef: null,
        jobRef: null,
        importRef: null,
        cancellation: "NOT_CANCELLABLE",
        lastEvent: { type: event.type, occurredAt: event.occurred_at },
      });
      expect(item.actions).toEqual([
        {
          kind: "OPEN_ENTITY",
          label: "Open entity",
          enabled: true,
          disabledReason: null,
          href: `/${kind}/${event.resource_ref.split(":")[1]}`,
          command: null,
        },
      ]);
      for (const bucket of ["ACTIVE", "ATTENTION"] as const)
        expect((await activity.list(bucket, query())).items.some((row) => row.id === item.id)).toBe(
          false
        );
      expect(
        (await activity.list("HISTORY", query({ entity: `${kind}:${randomUUID()}` }))).items
      ).toEqual([]);
      const detail = await activity.detail(item.id);
      expect(detail).toEqual({
        item,
        selectedRelease: null,
        score: null,
        subjobs: [],
        mediaTruth: null,
        journal: null,
        recovery: null,
        transitions: [
          {
            phase: "COMPLETED",
            state: item.state,
            occurredAt: event.occurred_at,
            explanation: "Representations: 2 to 1",
          },
        ],
      });
      expect(JSON.stringify(detail)).not.toMatch(/private|secret-credential|payload|unrelated/);
      expect(await activity.detail(`${item.id}:extra`)).toBeNull();
      expect(await db.selectFrom("events").selectAll().orderBy("id").execute()).toEqual(before);
    }
  );

  it.each([
    "{broken",
    "null",
    "[]",
    JSON.stringify({ targetIds: [] }),
    JSON.stringify({ previousTargetIds: [], targetIds: ["/private/credential"] }),
    JSON.stringify({
      previousTargetIds: [],
      targetIds: Array(501).fill("00000000-0000-4000-8000-000000000001"),
    }),
    JSON.stringify({
      previousTargetIds: [],
      targetIds: Array(2).fill("00000000-0000-4000-8000-000000000001"),
    }),
    JSON.stringify({ previousTargetIds: [], targetIds: [], reason: "x".repeat(262_144) }),
  ])("keeps malformed or unbounded assignment payloads private (%#)", async (payload) => {
    const event = await assignmentEvent("movie", payload);
    const detail = await activity.detail(`event:${event.id}`);
    expect(detail?.item).toMatchObject({
      phase: "COMPLETED",
      state: "file_assignments_updated",
      representation: null,
    });
    expect(detail?.transitions).toEqual([
      {
        phase: "COMPLETED",
        state: "file_assignments_updated",
        occurredAt: event.occurred_at,
        explanation: null,
      },
    ]);
    expect(JSON.stringify(detail)).not.toMatch(/private|credential|broken|previousTargetIds/);
  });

  it("reports a validated detach count without trusting payload prose", async () => {
    const event = await assignmentEvent(
      "series",
      JSON.stringify({
        previousTargetIds: [randomUUID()],
        targetIds: [],
        status: "password=secret",
        reason: "/private/path",
      })
    );
    expect((await activity.detail(`event:${event.id}`))?.item).toMatchObject({
      state: "file_detached",
      representation: "Representations: 1 to 0",
    });
  });

  it.each(["asc", "desc"] as const)(
    "keeps mixed History cursor ties and filters stable in %s order with invalid audit rows excluded before limiting",
    async (order) => {
      const event = await assignmentEvent("movie");
      const ids = [event.id];
      for (let i = 0; i < 11; i++) {
        const id = randomUUID();
        ids.push(id);
        await db
          .insertInto("events")
          .values({ ...event, id })
          .execute();
      }
      const invalid = [
        { id: randomUUID(), type: "library.movie.file-assignment.changed.extra" },
        { id: randomUUID(), type: "library.series.file-assignment.changed" },
        { id: "unsafe/path" },
        ...Array.from({ length: 12 }, (_, i) => ({
          id: randomUUID(),
          resource_ref: `movie:/private/path-${i}`,
        })),
        { id: randomUUID(), resource_ref: `movie:${randomUUID()}:extra` },
        { id: randomUUID(), resource_ref: `movie:${"g".repeat(8)}-0000-4000-8000-000000000001` },
      ];
      for (const row of invalid) {
        await db
          .insertInto("events")
          .values({ ...event, ...row })
          .execute();
        expect(await activity.detail(`event:${row.id}`)).toBeNull();
      }
      await assignmentEvent("series");
      const jobId = await runtime.engine.enqueue(
        "unrelated.fixture",
        {},
        {
          resourceRef: event.resource_ref,
          correlationId: event.correlation_id,
        }
      );
      await db
        .updateTable("jobs")
        .set({ status: "succeeded", queued_at: event.occurred_at, finished_at: event.occurred_at })
        .where("id", "=", jobId)
        .execute();
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 20; i++) {
        const page = await activity.list(
          "HISTORY",
          query({
            limit: 2,
            order,
            cursor,
            domain: "movie",
            entity: event.resource_ref,
            phase: "COMPLETED",
            from: event.occurred_at,
            to: event.occurred_at,
          })
        );
        seen.push(...page.items.map((item) => item.id));
        if (!page.page.hasMore) break;
        expect(page.page.cursor).toBeTruthy();
        cursor = page.page.cursor!;
      }
      const expected = [...ids.map((id) => `event:${id}`), `job:${jobId}`].sort((a, b) =>
        a.localeCompare(b)
      );
      expect(seen).toEqual(order === "asc" ? expected : expected.reverse());
      const domainOnly = await activity.list("HISTORY", query({ domain: "movie" }));
      expect(domainOnly.items.map((item) => item.id).sort()).toEqual([...seen].sort());
      expect(
        (
          await activity.list(
            "HISTORY",
            query({ entity: event.resource_ref, from: "2026-08-29T10:01:00.000Z" })
          )
        ).items
      ).toEqual([]);
    }
  );

  it("serves assignment History and isolated detail to a viewer under Observe without business writes", async () => {
    const temp = mkdtempSync(path.join(tmpdir(), "mediarr-activity-assignment-"));
    const app = await buildApp({
      config: loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: temp,
        MEDIARR_LOG_LEVEL: "error",
      }),
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(temp, "no-web"),
    });
    try {
      await app.ready();
      await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "activity-assignment-test" },
      });
      await createUser(db, {
        username: "viewer",
        password: "activity-assignment-viewer",
        role: "user",
      });
      const login = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { username: "viewer", password: "activity-assignment-viewer" },
      });
      const cookie = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;
      const event = await assignmentEvent("movie");
      await runtime.mode.setObserve(true);
      const snapshot = async () => ({
        events: await db.selectFrom("events").selectAll().orderBy("id").execute(),
        jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
        movieMappings: await db.selectFrom("movie_representation_files").selectAll().execute(),
        seriesMappings: await db.selectFrom("episode_representation_files").selectAll().execute(),
      });
      const before = await snapshot();
      const url = `/api/v1/activity/${encodeURIComponent(`event:${event.id}`)}`;
      expect((await app.inject({ url })).statusCode).toBe(401);
      const history = await app.inject({
        url: `/api/v1/activity/history?entity=${encodeURIComponent(event.resource_ref)}`,
        headers: { cookie },
      });
      expect(history.statusCode).toBe(200);
      expect(history.json().items).toHaveLength(1);
      const detail = await app.inject({ url, headers: { cookie } });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().activity.item).toEqual(history.json().items[0]);
      expect(detail.json().activity.item.actions.map((a: { kind: string }) => a.kind)).toEqual([
        "OPEN_ENTITY",
      ]);
      expect(detail.json().activity.transitions).toHaveLength(1);
      expect(detail.body).not.toMatch(/private|secret-credential|payload/);
      expect(await snapshot()).toEqual(before);
    } finally {
      await app.close();
      const relative = path.relative(path.resolve(tmpdir()), path.resolve(temp));
      if (
        relative.startsWith("..") ||
        path.isAbsolute(relative) ||
        !path.basename(temp).startsWith("mediarr-activity-assignment-")
      )
        throw new Error("Unsafe fixture cleanup");
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it("groups acquisition subjobs under one active grab and preserves missing Deluge telemetry as UNKNOWN", async () => {
    const now = "2026-08-29T10:00:00.000Z";
    await db
      .insertInto("download_clients")
      .values({
        id: "deluge-1",
        name: "Deluge",
        kind: "deluge",
        enabled: 1,
        priority: 1,
        host: "deluge",
        port: 8112,
        use_ssl: 0,
        url_base: null,
        username: null,
        password: null,
        api_key: null,
        category: "mediarr",
        settings: "{}",
        created_at: now,
        updated_at: now,
      })
      .execute();
    await insertGrab({
      download_client_id: "deluge-1",
      external_client_job_id: "ABC123",
      last_progress: null,
    });
    await runtime.engine.enqueue(
      "acquire.search",
      {},
      { correlationId: "corr-1", resourceRef: "movie:movie-1" }
    );

    runtime.clientRouter.listConfigured = async () => [
      {
        config: {
          id: "deluge-1",
          name: "Deluge",
          kind: "deluge",
          host: "deluge",
          port: 8112,
          useSsl: false,
          urlBase: null,
          username: null,
          password: null,
          apiKey: null,
          category: "mediarr",
          settings: {},
        },
        adapter: {
          kind: "deluge",
          capabilities: capabilityTable("torrent", {
            supportsPause: true,
            supportsRemove: true,
            supportsCategories: true,
            reportsOutputPath: true,
            supportsSeedingState: true,
            supportsAddPaused: true,
          }),
          testConnection: async () => ({ ok: true }),
          add: async () => ({ externalId: "ABC123" }),
          getJobs: async () => [
            {
              externalId: "abc123",
              name: "Dune",
              state: "downloading",
              progress: 0.42,
              sizeBytes: 1_000,
              uploadedBytes: null,
              ratio: null,
              seedingTimeSeconds: null,
              etaSeconds: null,
              category: null,
              savePath: "/downloads",
              contentPath: null,
              seeding: false,
              errorMessage: null,
            },
          ],
        },
      },
    ];

    const page = await activity.list("ACTIVE", query());
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      id: "grab:grab-1",
      phase: "DOWNLOADING",
      representation: "uhd",
      client: { kind: "deluge" },
    });
    expect(page.items[0]!.progress).toMatchObject({
      percent: 42,
      totalBytes: 1_000,
      downloadedBytes: 420,
      etaSeconds: null,
      ratio: null,
      speedBytesPerSecond: null,
    });
    expect(JSON.stringify(page.items[0])).not.toContain("password");
  });

  it("projects reconciliation-required as Attention and never offers a duplicate-producing retry", async () => {
    await insertGrab({
      status: "reconciliation_required",
      failure_reason: "dispatch_unknown_unprovable_absence",
      completed_at: "2026-08-29T10:05:00.000Z",
    });
    await runtime.attention.raise({
      fingerprint: "activity:grab:grab-1:dispatch_unknown_unprovable_absence",
      kind: "download-reconciliation",
      severity: "critical",
      title: "Download requires reconciliation",
      source: "download-recovery",
      affected: { activityId: "grab:grab-1", grabId: "grab-1", resourceRef: "movie:movie-1" },
      actions: ["resolve"],
    });
    const page = await activity.list("ATTENTION", query());
    expect(page.items[0]).toMatchObject({
      phase: "RECONCILING",
      attention: true,
      attentionRef: expect.any(String),
      error: { code: "RECONCILIATION_REQUIRED", userActionRequired: true },
    });
    const openAttention = page.items[0]!.actions.find((action) => action.kind === "OPEN_ATTENTION");
    expect(openAttention?.href).toBe(`/operations#attention-${page.items[0]!.attentionRef}`);
    expect(page.items[0]!.actions.some((action) => action.kind === "RETRY")).toBe(false);
    expect(page.items[0]!.cancellation).toBe("ALREADY_TERMINAL");
  });

  it("lets a failed grab leave Attention once a later grab imported, or once it is dismissed", async () => {
    await insertGrab({ id: "grab-failed", status: "failed", failure_reason: "client_reported_failure", grabbed_at: "2026-08-29T10:00:00.000Z", correlation_id: "corr-a", idempotency_key: "a" });
    await insertGrab({ id: "grab-other", status: "failed", resource_ref: "movie:movie-2", failure_reason: "stalled", grabbed_at: "2026-08-29T10:00:00.000Z", correlation_id: "corr-b", idempotency_key: "b" });
    await insertGrab({ id: "grab-reconcile", status: "reconciliation_required", resource_ref: "movie:movie-3", grabbed_at: "2026-08-29T10:00:00.000Z", correlation_id: "corr-c", idempotency_key: "c" });
    const attentionIds = async () => (await activity.list("ATTENTION", query())).items.map((item) => item.id).sort();
    expect(await attentionIds()).toEqual(["grab:grab-failed", "grab:grab-other", "grab:grab-reconcile"]);
    // A later import of another version does not settle it; one of the same version does.
    await insertGrab({ id: "grab-other-version", status: "imported", representation_slot_key: "hd", grabbed_at: "2026-08-30T10:00:00.000Z", correlation_id: "corr-d", idempotency_key: "d" });
    expect(await attentionIds()).toContain("grab:grab-failed");
    await insertGrab({ id: "grab-imported", status: "imported", grabbed_at: "2026-08-30T10:00:00.000Z", correlation_id: "corr-e", idempotency_key: "e" });
    expect(await attentionIds()).toEqual(["grab:grab-other", "grab:grab-reconcile"]);
    // History keeps the superseded failure.
    expect((await activity.list("HISTORY", query())).items.map((item) => item.id)).toContain("grab:grab-failed");
    // Only a finished failure can be dismissed; a reconciliation still needs an action.
    expect(await activity.dismiss("grab:grab-reconcile", { adult: false }, "admin")).toBe("not_dismissable");
    expect(await activity.dismiss("grab:missing", { adult: false }, "admin")).toBe("not_found");
    expect(await activity.dismiss("grab:grab-other", { adult: false }, "admin")).toBe("dismissed");
    expect(await activity.dismiss("grab:grab-other", { adult: false }, "admin")).toBe("dismissed");
    expect(await attentionIds()).toEqual(["grab:grab-reconcile"]);
    expect((await activity.count("ATTENTION", query(), { adult: false })).count).toBe(1);
  });

  it("disables effectful controls in SHADOW_OBSERVE while keeping read navigation available", async () => {
    const jobId = await runtime.engine.enqueue(
      "maintenance.inspect",
      {},
      { resourceRef: "movie:movie-2" }
    );
    await runtime.mode.setObserve(true);
    const page = await activity.list("ACTIVE", query({ entity: "movie:movie-2" }));
    const item = page.items.find((candidate) => candidate.jobRef === jobId)!;
    const cancel = item.actions.find((action) => action.kind === "CANCEL")!;
    expect(cancel.enabled).toBe(false);
    expect(cancel.disabledReason).toMatch(/SHADOW_OBSERVE/);
    expect(item.actions.find((action) => action.kind === "OPEN_ENTITY")?.enabled).toBe(true);
  });

  it("explains a permission failure with the path and a fix command (OP106)", async () => {
    await insertGrab({
      status: "failed",
      failure_reason: "import failed: EACCES: permission denied, open '/nonexistent-mediarr/movies/Dune.mkv'",
      completed_at: "2026-08-29T10:05:00.000Z",
    });
    const [row] = (await activity.list("ATTENTION", query())).items;
    expect(row?.error).toMatchObject({
      code: "PATH_PERMISSION_DENIED",
      permission: {
        path: "/nonexistent-mediarr/movies/Dune.mkv",
        ownerUid: null,
        mode: null,
        fixCommand: expect.stringContaining("'/nonexistent-mediarr/movies'"),
      },
    });
  });

  it("redacts raw event payloads and exposes bounded journal/detail evidence", async () => {
    await insertGrab({
      status: "failed",
      failure_reason: "Media Truth validation failed",
      completed_at: "2026-08-29T10:05:00.000Z",
      import_plan_id: "plan-1",
    });
    await db
      .insertInto("import_plans")
      .values({
        id: "plan-1",
        status: "failed",
        plan: JSON.stringify({ source: "/secret/input", target: "/library" }),
        correlation_id: "corr-1",
        created_at: "2026-08-29T10:01:00.000Z",
        updated_at: "2026-08-29T10:05:00.000Z",
        completed_at: "2026-08-29T10:05:00.000Z",
        error: "Media Truth validation failed",
        op_count: 1,
      })
      .execute();
    await db
      .insertInto("file_operations")
      .values({
        id: "op-1",
        plan_id: "plan-1",
        step_index: 0,
        kind: "verify",
        source_path: "/secret/input",
        target_path: null,
        expected: "{}",
        state: "failed",
        attempt: 1,
        started_at: null,
        finished_at: null,
        error: "invalid media",
      })
      .execute();
    await db
      .insertInto("events")
      .values({
        id: "event-1",
        type: "media_truth.failed",
        occurred_at: "2026-08-29T10:04:00.000Z",
        correlation_id: "corr-1",
        resource_ref: "movie:movie-1",
        job_id: null,
        payload: JSON.stringify({
          reason: "invalid media",
          url: "https://user:secret@example.test/download",
          authorization: "Bearer secret",
        }),
      })
      .execute();
    const detail = await activity.detail("grab:grab-1");
    expect(detail?.mediaTruth?.status).toBe("FAILED");
    expect(detail?.journal).toMatchObject({ planId: "plan-1", failedOperations: 1 });
    expect(JSON.stringify(detail)).not.toContain("example.test");
    expect(JSON.stringify(detail)).not.toContain("Bearer secret");
    expect(JSON.stringify(detail)).not.toContain("/secret/input");
  });

  it("projects an in-flight interactive search from the event ledger and removes it at its terminal event", async () => {
    const started = new Date().toISOString();
    await db
      .insertInto("events")
      .values({
        id: "search-start",
        type: "search.interactive_started",
        occurred_at: started,
        correlation_id: "interactive-corr",
        resource_ref: "movie:interactive",
        job_id: null,
        payload: "{}",
      })
      .execute();
    const active = await activity.list("ACTIVE", query());
    expect(active.items).toContainEqual(
      expect.objectContaining({ id: "event:search-start", phase: "SEARCHING", state: "running" })
    );
    await db
      .insertInto("events")
      .values({
        id: "search-done",
        type: "search.interactive_evaluated",
        occurred_at: new Date(Date.now() + 1).toISOString(),
        correlation_id: "interactive-corr",
        resource_ref: "movie:interactive",
        job_id: null,
        payload: "{}",
      })
      .execute();
    expect(
      (await activity.list("ACTIVE", query())).items.some(
        (item) => item.id === "event:search-start"
      )
    ).toBe(false);
  });

  it("redacts secret URLs in job failures and reports cancel-request fencing truthfully", async () => {
    const failedId = await runtime.engine.enqueue(
      "secret.fixture",
      {},
      { resourceRef: "movie:secret" }
    );
    await db
      .updateTable("jobs")
      .set({
        status: "failed",
        finished_at: new Date().toISOString(),
        error: JSON.stringify({
          message: "request to https://user:pass@example.test/api?token=abc failed",
        }),
      })
      .where("id", "=", failedId)
      .execute();
    const failure = (await activity.list("ATTENTION", query({ entity: "movie:secret" }))).items[0]!;
    expect(JSON.stringify(failure)).not.toContain("example.test");
    expect(failure.error?.why).toContain("[withheld URL]");

    const queuedId = await runtime.engine.enqueue(
      "cancel.fixture",
      {},
      { resourceRef: "movie:cancel" }
    );
    await db.updateTable("jobs").set({ cancel_requested: 1 }).where("id", "=", queuedId).execute();
    const queued = (await activity.list("ACTIVE", query({ entity: "movie:cancel" }))).items[0]!;
    expect(queued.cancellation).toBe("CANCEL_REQUESTED");
    expect(queued.actions.find((action) => action.kind === "CANCEL")).toMatchObject({
      enabled: false,
      disabledReason: "Cancellation is already requested",
    });
  });

  it.each([
    ["ACTIVE", "pending", "downloading"],
    ["ATTENTION", "dead", "failed"],
    ["HISTORY", "delivered", "imported"],
  ] as const)(
    "keeps exact media entity filtering across the %s projection",
    async (bucket, status, grabStatus) => {
      const refs = ["movie:filter-movie", "series:filter-series"];
      for (const ref of refs) {
        await insertGrab({
          id: ref,
          resource_ref: ref,
          correlation_id: ref,
          idempotency_key: ref,
          status: grabStatus,
        });
      }
      await db
        .insertInto("outbox")
        .values({
          id: "unrelated-system",
          kind: "mediaserver.refresh",
          payload: "{}",
          dedupe_key: null,
          status,
          attempt: 0,
          max_attempts: 5,
          next_attempt_at: "2026-08-29T12:00:00.000Z",
          last_error: null,
          created_at: "2026-08-29T11:00:00.000Z",
          delivered_at: status === "delivered" ? "2026-08-29T11:05:00.000Z" : null,
        })
        .execute();
      const before = await db.selectFrom("outbox").selectAll().execute();
      expect(
        (await activity.list(bucket, query())).items.some(
          (item) => item.id === "outbox:unrelated-system"
        )
      ).toBe(true);
      for (const order of ["asc", "desc"] as const) {
        for (const ref of refs) {
          const page = await activity.list(bucket, query({ entity: ref, limit: 1, order }));
          expect(page.items.map((item) => item.entityRef)).toEqual([ref]);
          expect(page.page).toMatchObject({ cursor: null, hasMore: false });
        }
        const empty = await activity.list(bucket, query({ entity: "movie:no-activity", order }));
        expect(empty.items).toEqual([]);
        expect(empty.page).toMatchObject({ cursor: null, hasMore: false });
      }
      expect(await db.selectFrom("outbox").selectAll().execute()).toEqual(before);
    }
  );

  it.each(["movie:no-history", "series:no-history"])(
    "does not paginate unrelated system history for %s",
    async (entity) => {
      await db
        .insertInto("outbox")
        .values(
          Array.from({ length: 5 }, (_, index) => ({
            id: `system-${index}`,
            kind: "mediaserver.refresh",
            payload: "{}",
            dedupe_key: null,
            status: "delivered",
            attempt: 0,
            max_attempts: 5,
            next_attempt_at: "2026-08-29T12:00:00.000Z",
            last_error: null,
            created_at: "2026-08-29T11:00:00.000Z",
            delivered_at: "2026-08-29T11:05:00.000Z",
          }))
        )
        .execute();
      const global = await activity.list("HISTORY", query({ limit: 1 }));
      expect(global.items).toHaveLength(1);
      expect(global.page.hasMore).toBe(true);
      const exact = await activity.list("HISTORY", query({ entity, limit: 1 }));
      expect(exact.items).toEqual([]);
      expect(exact.page).toMatchObject({ cursor: null, hasMore: false });
    }
  );

  it("projects dead Outbox publication without exposing its secret-bearing payload", async () => {
    await db
      .insertInto("outbox")
      .values({
        id: "outbox-dead",
        kind: "mediaserver.refresh",
        payload: JSON.stringify({ apiKey: "secret", paths: ["/media/private"] }),
        dedupe_key: null,
        status: "dead",
        attempt: 5,
        max_attempts: 5,
        next_attempt_at: "2026-08-29T12:00:00.000Z",
        last_error: "POST https://user:pass@example.test/refresh?token=secret failed",
        created_at: "2026-08-29T11:00:00.000Z",
        delivered_at: null,
      })
      .execute();
    const page = await activity.list("ATTENTION", query({ source: "mediaserver.refresh" }));
    expect(page.items[0]).toMatchObject({
      id: "outbox:outbox-dead",
      phase: "FAILED",
      source: "mediaserver.refresh",
    });
    expect(JSON.stringify(page.items[0])).not.toContain("example.test");
    expect(JSON.stringify(await activity.detail("outbox:outbox-dead"))).not.toContain("apiKey");
    expect(JSON.stringify(await activity.detail("outbox:outbox-dead"))).not.toContain(
      "/media/private"
    );
  });

  it("explains the first Download Recovery failure classes centrally", async () => {
    await insertGrab({
      id: "stalled",
      resource_ref: "movie:stalled",
      correlation_id: "stalled-corr",
      idempotency_key: "stalled-key",
      status: "failed",
      failure_reason: "stalled",
      completed_at: "2026-08-29T10:10:00.000Z",
    });
    await insertGrab({
      id: "client-error",
      resource_ref: "movie:client-error",
      correlation_id: "client-error-corr",
      idempotency_key: "client-error-key",
      status: "failed",
      failure_reason: "client_reported_failure: Deluge error state",
      completed_at: "2026-08-29T10:11:00.000Z",
    });
    await insertGrab({
      id: "import-error",
      resource_ref: "movie:import-error",
      correlation_id: "import-error-corr",
      idempotency_key: "import-error-key",
      status: "failed",
      failure_reason: "import_failure: no files matched the target",
      completed_at: "2026-08-29T10:12:00.000Z",
    });
    await insertGrab({
      id: "unsafe-archive",
      resource_ref: "movie:unsafe-archive",
      correlation_id: "unsafe-archive-corr",
      idempotency_key: "unsafe-archive-key",
      status: "failed",
      failure_reason: "import_failure: archive unpack unsafe_archive: PATH_TRAVERSAL",
      completed_at: "2026-08-29T10:13:00.000Z",
    });
    const codes = new Set(
      (await activity.list("ATTENTION", query())).items.map((item) => item.error?.code)
    );
    expect(codes.has("DOWNLOAD_STALLED")).toBe(true);
    expect(codes.has("DOWNLOAD_CLIENT_ERROR")).toBe(true);
    expect(codes.has("IMPORT_FAILED")).toBe(true);
    expect(codes.has("UNSAFE_ARCHIVE")).toBe(true);
  });

  it("paginates a large durable history without loading it into one response", async () => {
    const rows = Array.from({ length: 1_200 }, (_, i) => ({
      id: `history-${String(i).padStart(4, "0")}`,
      type: "history.fixture",
      status: "succeeded" as const,
      priority: 0,
      resource_ref: `movie:m-${i}`,
      payload: "{}",
      idempotency_key: null,
      attempt: 1,
      max_attempts: 1,
      backoff_base_ms: 1,
      run_at: new Date(Date.UTC(2026, 7, 29, 8, 0, i)).toISOString(),
      timeout_ms: null,
      queued_at: new Date(Date.UTC(2026, 7, 29, 8, 0, i)).toISOString(),
      started_at: null,
      finished_at: new Date(Date.UTC(2026, 7, 29, 8, 0, i + 1)).toISOString(),
      lease_expires_at: null,
      heartbeat_at: null,
      worker_id: null,
      cancel_requested: 0,
      parent_job_id: null,
      progress_current: null,
      progress_total: null,
      progress_unit: null,
      phase: null,
      result: null,
      error: null,
      correlation_id: `history-corr-${i}`,
      workload: null,
      waiting_reason: null,
      execution_generation: 0,
    }));
    for (let i = 0; i < rows.length; i += 200)
      await db
        .insertInto("jobs")
        .values(rows.slice(i, i + 200))
        .execute();
    const first = await activity.list("HISTORY", query({ limit: 100 }));
    expect(first.items).toHaveLength(100);
    expect(first.page.hasMore).toBe(true);
    expect(first.page.cursor).toBeTruthy();
    const second = await activity.list(
      "HISTORY",
      query({ limit: 100, cursor: first.page.cursor! })
    );
    expect(second.items).toHaveLength(100);
    expect(new Set([...first.items, ...second.items].map((item) => item.id)).size).toBe(200);
  });

  it.each(["ACTIVE", "HISTORY", "ATTENTION"] as const)(
    "resolves and filters Book work/edition activity in %s without writes",
    async (bucket) => {
      const books = new BookRepository(db);
      const authorId = await books.createAuthor({ name: "Ursula Le Guin" });
      const workId = await books.addWork(authorId, { title: "Earthsea", firstPublishedYear: 1968 });
      const editionId = await books.addEdition(workId, {
        kind: "ebook",
        language: "en",
        editionName: "Anniversary",
      });
      const refs = [
        `book-work:${workId}`,
        `book-edition:${editionId}`,
        `book:${workId}`,
        "movie:unrelated",
        "book-edition:missing",
      ];
      for (const [index, resourceRef] of refs.entries()) {
        await insertGrab({
          id: `book-activity-${index}`,
          resource_ref: resourceRef,
          correlation_id: `book-activity-corr-${index}`,
          idempotency_key: `book-activity-key-${index}`,
          status: bucket === "ACTIVE" ? "downloading" : "failed",
          representation_slot_key: "epub",
        });
      }
      const before = await db.selectFrom("grabs").selectAll().orderBy("id").execute();
      const rows = await activity.list(bucket, query({ domain: "book" }));
      expect(rows.items.map((item) => item.entityRef).sort()).toEqual(
        refs.filter((ref) => !ref.startsWith("movie:")).sort()
      );
      expect(rows.items.every((item) => item.domain === "book")).toBe(true);
      for (const ref of refs.slice(0, 3)) {
        const item = rows.items.find((row) => row.entityRef === ref)!;
        expect(item.entityTitle).toContain("Earthsea");
        if (ref.startsWith("book-edition:"))
          expect(item.entityTitle).toBe("Earthsea · Anniversary");
        expect(item.actions.find((action) => action.kind === "OPEN_ENTITY")?.href).toBe(
          `/books/${workId}`
        );
      }
      const missing = rows.items.find((item) => item.entityRef === "book-edition:missing")!;
      expect(missing.actions.some((action) => action.kind === "OPEN_ENTITY")).toBe(false);
      const exact = await activity.list(
        bucket,
        query({ domain: "book-edition", entity: `book-edition:${editionId}` })
      );
      expect(exact.items.map((item) => item.entityRef)).toEqual([`book-edition:${editionId}`]);
      expect(await db.selectFrom("grabs").selectAll().orderBy("id").execute()).toEqual(before);
      expect(await db.selectFrom("jobs").select("id").execute()).toEqual([]);
    }
  );

  it("includes Book jobs and interactive search events in the aggregate domain filter", async () => {
    const books = new BookRepository(db);
    const authorId = await books.createAuthor({ name: "Ursula Le Guin" });
    const workId = await books.addWork(authorId, { title: "Earthsea" });
    const editionId = await books.addEdition(workId, { kind: "ebook", language: "en" });
    const jobId = await runtime.engine.enqueue(
      "book.fixture",
      {},
      { resourceRef: `book-work:${workId}` }
    );
    await runtime.engine.enqueue("movie.fixture", {}, { resourceRef: "movie:unrelated" });
    await db
      .insertInto("events")
      .values([
        {
          id: "book-search",
          type: "search.interactive_started",
          occurred_at: new Date().toISOString(),
          correlation_id: "book-search-corr",
          resource_ref: `book-edition:${editionId}`,
          job_id: null,
          payload: "{}",
        },
        {
          id: "movie-search",
          type: "search.interactive_started",
          occurred_at: new Date().toISOString(),
          correlation_id: "movie-search-corr",
          resource_ref: "movie:unrelated",
          job_id: null,
          payload: "{}",
        },
      ])
      .execute();
    const jobsBefore = await db.selectFrom("jobs").selectAll().orderBy("id").execute();
    const eventsBefore = await db.selectFrom("events").selectAll().orderBy("id").execute();
    const page = await activity.list("ACTIVE", query({ domain: "book" }));
    expect(page.items.map((item) => item.id).sort()).toEqual(
      ["event:book-search", `job:${jobId}`].sort()
    );
    const titleSearch = await activity.list("ACTIVE", query({ domain: "book", text: "Earthsea" }));
    expect(titleSearch.items.map((item) => item.id).sort()).toEqual(
      page.items.map((item) => item.id).sort()
    );
    const editionSearch = await activity.list("ACTIVE", query({ domain: "book", text: "ebook" }));
    expect(editionSearch.items.map((item) => item.id)).toEqual(["event:book-search"]);
    for (const item of page.items) {
      expect(item.domain).toBe("book");
      expect(item.entityTitle).toContain("Earthsea");
      expect(item.actions.find((action) => action.kind === "OPEN_ENTITY")?.href).toBe(
        `/books/${workId}`
      );
    }
    expect(await db.selectFrom("jobs").selectAll().orderBy("id").execute()).toEqual(jobsBefore);
    expect(await db.selectFrom("events").selectAll().orderBy("id").execute()).toEqual(eventsBefore);
  });
});
