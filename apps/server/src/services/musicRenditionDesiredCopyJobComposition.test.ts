import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { EventLog, JobEngine, ResourceGovernor } from "@mediarr/jobs";
import { createMusicDesiredFixture } from "../../test-fixtures/music-rendition-desired.js";
import { createCompletedMusicDesiredStage } from "../../test-fixtures/music-rendition-completed-stage.js";
import { inspectMusicRenditionDesiredPendingHistory } from "./musicRenditionDesiredPendingHistory.js";

describe.each(await testDialects())(
  "Music completed copy-job composition [$name]",
  ({ create, name }) => {
    let f: Awaited<ReturnType<typeof createMusicDesiredFixture>>;
    beforeEach(async () => {
      f = await createMusicDesiredFixture(create);
    });
    afterEach(async () => f?.cleanup());
    const read = () => inspectMusicRenditionDesiredPendingHistory(f.db, f.target);
    const setup = async () => {
      const stage = await createCompletedMusicDesiredStage(f);
      const bound = stage.bindings.request;
      const result = {
        derivationId: stage.id,
        originalFileId: stage.sourceFileAssetId,
        derivedFileId: stage.derivedFileAssetId,
        originalRetained: true,
        representationId: f.target.representationId,
      };
      const engine = new JobEngine(f.db, {
        pollMs: 10,
        workerId: "synthetic-copy-history-worker",
        governor: new ResourceGovernor(f.db, undefined, 60_000, name),
      });
      // Actual job lifecycle and event storage, not the Linux/native production copy handler.
      engine.registerHandler("music.title-copy", async (ctx) => {
        await new EventLog(f.db).append("music.title-copied", {
          jobId: ctx.jobId,
          correlationId: ctx.correlationId,
          resourceRef: `album:${bound.albumId}`,
          payload: {
            albumId: bound.albumId,
            editionId: bound.editionId,
            trackId: bound.trackId,
            originalFileId: stage.sourceFileAssetId,
            derivedFileId: stage.derivedFileAssetId,
            derivationId: stage.id,
            actorUserId: bound.actorUserId,
            jobId: ctx.jobId,
            originalRetained: true,
            representationId: bound.representationId,
            mode: bound.mode,
          },
        });
        return result;
      });
      const jobId = await engine.enqueue("music.title-copy", bound, {
        resourceRef: `album:${bound.albumId}`,
        correlationId: randomUUID(),
        idempotencyKey: `music-title-copy:${stage.id}`,
        maxAttempts: 1,
        workload: "import",
      });
      try {
        await engine.start();
        await vi.waitFor(async () => expect((await engine.get(jobId))?.status).toBe("succeeded"), {
          timeout: 15000,
        });
      } finally {
        await engine.stop();
      }
      const event = await f.db
        .selectFrom("events")
        .selectAll()
        .where("job_id", "=", jobId)
        .where("type", "=", "music.title-copied")
        .executeTakeFirstOrThrow();
      return { stage, jobId, event, result };
    };

    it("settles only an exact successful copy job with its canonical completed artifact and event", async () => {
      const { jobId } = await setup();
      const before = await f.db
        .selectFrom("jobs")
        .selectAll()
        .where("id", "=", jobId)
        .executeTakeFirstOrThrow();
      const output = await read();
      expect(output).toMatchObject({
        settled: true,
        blockers: [],
        jobCount: 1,
        leaseCount: 1,
        completeness: "partial",
      });
      expect(output).not.toHaveProperty("canSave");
      expect(JSON.stringify(output)).not.toContain(f.directory);
      expect(
        await f.db.selectFrom("jobs").selectAll().where("id", "=", jobId).executeTakeFirstOrThrow()
      ).toEqual(before);
    });

    it.each([
      "missing-event",
      "duplicate-event",
      "actor",
      "correlation",
      "derived-file",
      "result",
      "retained-lease",
      "active",
      "duplicate-idempotency",
      "resource-generation",
      "resource-workload",
      "resource-class",
      "resource-keys",
      "resource-retained",
      "resource-time",
      "resource-missing",
      "resource-expired-at-finish",
      "resource-release-before-finish",
    ] as const)("holds %s instead of releasing job history", async (part) => {
      const { jobId, stage, event, result } = await setup();
      const before = await read();
      expect(before.settled).toBe(true);
      if (part === "missing-event")
        await f.db.deleteFrom("events").where("id", "=", event.id).execute();
      else if (part === "duplicate-event")
        await f.db
          .insertInto("events")
          .values({ ...event, id: randomUUID() })
          .execute();
      else if (part === "correlation")
        await f.db
          .updateTable("events")
          .set({ correlation_id: randomUUID() })
          .where("id", "=", event.id)
          .execute();
      else if (part === "actor" || part === "derived-file") {
        const payload = JSON.parse(event.payload);
        if (part === "actor") payload.actorUserId = randomUUID();
        else payload.derivedFileId = randomUUID();
        await f.db
          .updateTable("events")
          .set({ payload: JSON.stringify(payload) })
          .where("id", "=", event.id)
          .execute();
      } else if (part === "result")
        await f.db
          .updateTable("jobs")
          .set({ result: JSON.stringify({ ...result, derivedFileId: randomUUID() }) })
          .where("id", "=", jobId)
          .execute();
      else if (part === "retained-lease")
        await f.db
          .updateTable("jobs")
          .set({ lease_expires_at: new Date(Date.now() + 60000).toISOString() })
          .where("id", "=", jobId)
          .execute();
      else if (part === "active")
        await f.db
          .updateTable("jobs")
          .set({ status: "queued", result: null, finished_at: null })
          .where("id", "=", jobId)
          .execute();
      else if (part.startsWith("resource-")) {
        const lease = await f.db
          .selectFrom("resource_leases")
          .selectAll()
          .where("job_id", "=", jobId)
          .executeTakeFirstOrThrow();
        if (part === "resource-missing") {
          await f.db.deleteFrom("resource_leases").where("id", "=", lease.id).execute();
        } else if (
          part === "resource-expired-at-finish" ||
          part === "resource-release-before-finish"
        ) {
          const job = await f.db
            .selectFrom("jobs")
            .select("finished_at")
            .where("id", "=", jobId)
            .executeTakeFirstOrThrow();
          const finished = job.finished_at!;
          const early = new Date(Date.parse(finished) - 1).toISOString();
          await f.db
            .updateTable("resource_leases")
            .set(
              part === "resource-expired-at-finish"
                ? {
                    acquired_at: "2000-01-01T00:00:00.000Z",
                    heartbeat_at: "2000-01-01T00:00:00.000Z",
                    expires_at: early,
                  }
                : {
                    acquired_at: "2000-01-01T00:00:00.000Z",
                    heartbeat_at: "2000-01-01T00:00:00.000Z",
                    released_at: early,
                  }
            )
            .where("id", "=", lease.id)
            .execute();
        } else {
          const changed =
            part === "resource-generation"
              ? { execution_generation: lease.execution_generation! + 1 }
              : part === "resource-workload"
                ? { workload: "enrichment" }
                : part === "resource-class"
                  ? { resource_class: "cpu" }
                  : part === "resource-keys"
                    ? { keys: JSON.stringify(["workload:enrichment"]) }
                    : part === "resource-retained"
                      ? { released_at: null }
                      : { released_at: "2000-01-01T00:00:00.000Z" };
          await f.db
            .updateTable("resource_leases")
            .set(changed)
            .where("id", "=", lease.id)
            .execute();
        }
      } else {
        const row = await f.db
          .selectFrom("jobs")
          .selectAll()
          .where("id", "=", jobId)
          .executeTakeFirstOrThrow();
        await f.db
          .insertInto("jobs")
          .values({ ...row, id: randomUUID(), idempotency_key: `music-title-copy:${stage.id}` })
          .execute();
      }
      const output = await read();
      expect(output.settled).toBe(false);
      expect(output.revision).not.toBe(before.revision);
    });
  }
);
