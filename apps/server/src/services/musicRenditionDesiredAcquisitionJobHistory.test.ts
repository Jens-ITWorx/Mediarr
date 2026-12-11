import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { EventLog, JobEngine } from "@mediarr/jobs";
import { createMusicDesiredFixture } from "../../test-fixtures/music-rendition-desired.js";
import { inspectMusicRenditionDesiredAcquisitionJobHistory } from "./musicRenditionDesiredAcquisitionJobHistory.js";

const budget = () => ({ remainingRows: 500, remainingBytes: 1_048_576 });

describe.each(await testDialects())("Music desired acquisition history [$name]", ({ create }) => {
  let f: Awaited<ReturnType<typeof createMusicDesiredFixture>>;
  let jobPayload: Record<string, unknown>;
  let completed: {
    transferId: string;
    trackId: string;
    preparedRevision: string;
    desiredRevision: string;
    username: string;
    correlationId: string;
    representationId: string;
    editionId: string;
    albumIdentityId: string;
  };
  beforeEach(async () => {
    f = await createMusicDesiredFixture(create);
    const target = f.target;
    const trackId = randomUUID();
    const preparedRevision = "a".repeat(64);
    const desiredRevision = "b".repeat(64);
    jobPayload = {
      version: 2,
      actorUserId: randomUUID(),
      target,
      trackId,
      expectedPreparedRevision: preparedRevision,
      expectedDesiredRevision: desiredRevision,
    };
    completed = {
      transferId: randomUUID(),
      trackId,
      preparedRevision,
      desiredRevision,
      username: "SyntheticUser",
      correlationId: `music-rendition-desired-job:${randomUUID()}`,
      representationId: target.representationId,
      editionId: target.editionId,
      albumIdentityId: target.albumIdentityId,
    };
  });
  afterEach(async () => f?.cleanup());

  const expectedResult = (generation = 1) => ({
    status: "fulfilled",
    reason: null,
    fulfilledTracks: 1,
    winnerUsername: completed.username,
    transferId: completed.transferId,
    executionProof: {
      version: 1,
      transferId: completed.transferId,
      trackId: completed.trackId,
      preparedRevision: completed.preparedRevision,
      desiredRevision: completed.desiredRevision,
      executionGeneration: generation,
    },
  });
  const appendEvent = async (jobId: string, correlationId: string, result = expectedResult()) =>
    new EventLog(f.db).append("music.rendition.desired.fulfilled", {
      jobId,
      correlationId,
      resourceRef: `music-rendition-desired:${f.target.representationId}`,
      payload: {
        actorUserId: jobPayload.actorUserId,
        target: jobPayload.target,
        trackId: jobPayload.trackId,
        expectedPreparedRevision: jobPayload.expectedPreparedRevision,
        expectedDesiredRevision: jobPayload.expectedDesiredRevision,
        result,
      },
    });
  const appendQueuedEvent = async (jobId: string, correlationId: string) =>
    new EventLog(f.db).append("music.rendition.desired.queued", {
      jobId,
      correlationId,
      resourceRef: `music-rendition-desired:${f.target.representationId}`,
      payload: jobPayload,
    });
  const enqueue = async (result = expectedResult()) => {
    const engine = new JobEngine(f.db, { workerId: "synthetic-desired-history", pollMs: 5 });
    engine.registerHandler("music.rendition.desired.acquire", async (job) => {
      await appendEvent(job.jobId, job.correlationId, result);
      return result;
    });
    const id = await engine.enqueue("music.rendition.desired.acquire", jobPayload, {
      resourceRef: `music-rendition-desired:${f.target.representationId}`,
      idempotencyKey: `music-rendition-desired:${f.target.representationId}:${completed.trackId}:${completed.preparedRevision}:${completed.desiredRevision}`,
      correlationId: completed.correlationId,
      maxAttempts: 1,
    });
    completed.correlationId = `music-rendition-desired-job:${id}`;
    try {
      await appendQueuedEvent(id, String((await capture(id)).correlation_id));
      await engine.start();
      await vi.waitFor(async () => expect((await engine.get(id))?.status).toBe("succeeded"), {
        timeout: 5_000,
        interval: 10,
      });
    } finally {
      await engine.stop();
    }
    return id;
  };
  const jsonValid = (column: "payload" | "result") => {
    const ref = sql.ref(column);
    const bytes = isPostgresDb(f.db)
      ? sql`octet_length(${ref})`
      : sql`length(cast(${ref} as blob))`;
    return isPostgresDb(f.db)
      ? sql<number>`case when ${ref} is null then 1 when ${bytes} > 262144 then 0 when ${ref} is json with unique keys then 1 else 0 end`.as(
          `${column}_valid`
        )
      : sql<number>`case when ${ref} is null then 1 when typeof(${ref}) != 'text' or ${bytes} > 262144 then 0 when json_valid(${ref}) then case when exists (select 1 from json_tree(${ref}) as members where members.key is not null group by members.parent, members.key having count(*) > 1) then 0 else 1 end else 0 end`.as(
          `${column}_valid`
        );
  };
  const capture = async (id: string) =>
    f.db
      .selectFrom("jobs")
      .selectAll()
      .select([jsonValid("payload"), jsonValid("result")])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  const read = (
    jobs: readonly unknown[],
    evidence: unknown = completed,
    limits = budget(),
    db: Db = f.db
  ) => inspectMusicRenditionDesiredAcquisitionJobHistory(db, f.target, jobs, evidence, limits);

  it("verifies only the exact succeeded v2 job, v1 execution proof, and fulfilled event", async () => {
    const id = await enqueue();
    const output = await read([await capture(id)]);
    expect(output.verifiedJobIds).toEqual([id]);
    expect(output.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(output.consumed.rows).toBeGreaterThan(1);
  });

  it.each(["generation", "transfer", "winner", "track"] as const)(
    "holds a mismatched execution witness: %s",
    async (part) => {
      const id = await enqueue();
      const altered = {
        ...expectedResult(),
        executionProof: { ...expectedResult().executionProof },
      };
      if (part === "generation") altered.executionProof.executionGeneration++;
      if (part === "transfer") altered.executionProof.transferId = randomUUID();
      if (part === "winner") altered.winnerUsername = "OtherUser";
      if (part === "track") altered.executionProof.trackId = randomUUID();
      await f.db
        .updateTable("jobs")
        .set({ result: JSON.stringify(altered) })
        .where("id", "=", id)
        .execute();
      expect((await read([await capture(id)])).verifiedJobIds).toEqual([]);
    }
  );

  it("rejects duplicate events and duplicate-key JSON event payloads", async () => {
    const id = await enqueue();
    const row = await capture(id);
    await appendEvent(id, String(row.correlation_id));
    expect((await read([await capture(id)])).verifiedJobIds).toEqual([]);
    await f.db.deleteFrom("events").where("job_id", "=", id).execute();
    await appendQueuedEvent(id, String(row.correlation_id));
    await appendEvent(id, String(row.correlation_id));
    await f.db
      .updateTable("events")
      .set({ payload: '{"x":1,"x":2}' })
      .where("job_id", "=", id)
      .execute();
    expect((await read([await capture(id)])).verifiedJobIds).toEqual([]);
  });

  it("requires the transfer witness correlation to bind to the exact job ID", async () => {
    const id = await enqueue();
    const wrongAssociation = {
      ...completed,
      correlationId: `music-rendition-desired-job:${randomUUID()}`,
    };
    expect((await read([await capture(id)], wrongAssociation)).verifiedJobIds).toEqual([]);
  });

  it.each(["missing", "duplicate"] as const)(
    "requires exactly one queued event: %s",
    async (mode) => {
      const id = await enqueue();
      const row = await capture(id);
      if (mode === "missing") {
        await f.db
          .deleteFrom("events")
          .where("job_id", "=", id)
          .where("type", "=", "music.rendition.desired.queued")
          .execute();
      } else {
        await appendQueuedEvent(id, String(row.correlation_id));
      }
      expect((await read([await capture(id)])).verifiedJobIds).toEqual([]);
    }
  );

  it("holds ambiguous duplicate succeeded jobs for one transfer witness", async () => {
    const first = await enqueue();
    const second = await enqueue();
    expect(second).not.toBe(first);
    expect((await read([await capture(first), await capture(second)])).verifiedJobIds).toEqual([
      second,
    ]);
  });

  it("does not treat failed, cancelled, or unlinked evidence as acquisition proof", async () => {
    const id = await enqueue();
    await f.db.updateTable("jobs").set({ status: "failed" }).where("id", "=", id).execute();
    expect((await read([await capture(id)])).verifiedJobIds).toEqual([]);
    const next = await enqueue();
    expect((await read([await capture(next)], null)).verifiedJobIds).toEqual([]);
  });
});
