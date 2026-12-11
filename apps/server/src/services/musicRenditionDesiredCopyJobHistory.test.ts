import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { EventLog, JobEngine } from "@mediarr/jobs";
import { musicTitleCopyBindingsSchema } from "./musicTitleCopyContracts.js";
import { createMusicDesiredFixture } from "../../test-fixtures/music-rendition-desired.js";
import { createCompletedMusicDesiredStage } from "../../test-fixtures/music-rendition-completed-stage.js";
import { inspectMusicRenditionDesiredCopyJobHistory } from "./musicRenditionDesiredCopyJobHistory.js";

const fullBudget = () => ({ remainingRows: 500, remainingBytes: 1_048_576 });
type V2Bindings = Extract<ReturnType<typeof musicTitleCopyBindingsSchema.parse>, { version: 2 }>;
type CopyEvidence = {
  derivationId: string;
  sourceFileAssetId: string;
  derivedFileAssetId: string;
  bindings: V2Bindings;
};

function parseV2Bindings(value: unknown): V2Bindings {
  const parsed = musicTitleCopyBindingsSchema.parse(value);
  if (parsed.version !== 2) throw new Error("fixture requires V2 bindings");
  return parsed;
}

describe.each(await testDialects())("Music successful copy-job history [$name]", ({ create }) => {
  let f: Awaited<ReturnType<typeof createMusicDesiredFixture>>;
  let evidence: CopyEvidence;
  beforeEach(async () => {
    f = await createMusicDesiredFixture(create);
    const stage = await createCompletedMusicDesiredStage(f);
    if (stage.bindings.version !== 2) throw new Error("completed stage must be V2");
    evidence = {
      derivationId: stage.id,
      sourceFileAssetId: stage.sourceFileAssetId,
      derivedFileAssetId: stage.derivedFileAssetId,
      bindings: stage.bindings,
    };
  });
  afterEach(async () => f?.cleanup());

  const resultFor = (record: typeof evidence) => ({
    derivationId: record.derivationId,
    originalFileId: record.sourceFileAssetId,
    derivedFileId: record.derivedFileAssetId,
    originalRetained: true,
    representationId: record.bindings.request.representationId,
  });
  const payloadFor = () => evidence.bindings.request;
  const eventPayloadFor = (record: typeof evidence, jobId: string) => ({
    albumId: record.bindings.request.albumId,
    editionId: record.bindings.request.editionId,
    trackId: record.bindings.request.trackId,
    originalFileId: record.sourceFileAssetId,
    derivedFileId: record.derivedFileAssetId,
    derivationId: record.derivationId,
    actorUserId: record.bindings.request.actorUserId,
    jobId,
    originalRetained: true,
    mode: record.bindings.request.mode,
    representationId: record.bindings.request.representationId,
  });
  const enqueue = async (
    type = "music.title-copy",
    request: unknown = payloadFor(),
    record: typeof evidence = evidence,
    correlationId: string = randomUUID()
  ) => {
    const engine = new JobEngine(f.db, { workerId: "synthetic-copy-history-worker", pollMs: 5 });
    engine.registerHandler(type, async (job) => {
      const payload = job.payload as typeof record.bindings.request;
      await new EventLog(f.db).append("music.title-copied", {
        resourceRef: `album:${payload.albumId}`,
        correlationId: job.correlationId,
        jobId: job.jobId,
        payload: eventPayloadFor(record, job.jobId),
      });
      return resultFor(record);
    });
    const id = await engine.enqueue(type, request, {
      resourceRef: `album:${record.bindings.request.albumId}`,
      idempotencyKey: `music-title-copy:${record.derivationId}`,
      correlationId,
    });
    try {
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
  const capture = async (ids: readonly string[]) =>
    Promise.all(
      ids.map((id) =>
        f.db
          .selectFrom("jobs")
          .selectAll()
          .select([jsonValid("payload"), jsonValid("result")])
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      )
    );
  const read = (
    jobs: readonly unknown[],
    completed = [evidence],
    budget = fullBudget(),
    db: Db = f.db
  ) => inspectMusicRenditionDesiredCopyJobHistory(db, f.target, jobs, completed, budget);

  it("correlates the exact successful initial V2 job with its durable producer event", async () => {
    const id = await enqueue();
    const jobs = await capture([id]);
    const output = await read(jobs);
    expect(output.verifiedJobIds).toEqual([id]);
    expect(output.consumed).toMatchObject({ rows: expect.any(Number), bytes: expect.any(Number) });
    expect(output.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(output)).not.toContain("canSave");
    // The succeeded row above is synthetic terminal ledger state; no native worker ran.
  });

  it("preserves a producer-supported opaque correlation ID", async () => {
    const id = await enqueue("music.title-copy", payloadFor(), evidence, "copy-trace:synthetic-1");
    expect((await read(await capture([id]))).verifiedJobIds).toEqual([id]);
  });

  it.each(["missing-start", "event-before-start", "event-after-finish"] as const)(
    "holds an impossible producer timeline: %s",
    async (part) => {
      const id = await enqueue();
      expect((await read(await capture([id]))).verifiedJobIds).toEqual([id]);
      if (part === "missing-start")
        await f.db.updateTable("jobs").set({ started_at: null }).where("id", "=", id).execute();
      else
        await f.db
          .updateTable("events")
          .set({
            occurred_at:
              part === "event-before-start"
                ? "2000-01-01T00:00:00.000Z"
                : "2099-01-01T00:00:00.000Z",
          })
          .where("job_id", "=", id)
          .where("type", "=", "music.title-copied")
          .execute();
      expect((await read(await capture([id]))).verifiedJobIds).toEqual([]);
    }
  );

  it.each(["resource", "payload", "result", "worker", "cancel", "error", "lease"] as const)(
    "does not verify a job with mismatched %s facts",
    async (part) => {
      const id = await enqueue();
      if (part === "resource")
        await f.db
          .updateTable("jobs")
          .set({ resource_ref: `album:${randomUUID()}` })
          .where("id", "=", id)
          .execute();
      if (part === "payload")
        await f.db
          .updateTable("jobs")
          .set({ payload: JSON.stringify({ ...payloadFor(), trackId: randomUUID() }) })
          .where("id", "=", id)
          .execute();
      if (part === "result")
        await f.db
          .updateTable("jobs")
          .set({ result: JSON.stringify({ ...resultFor(evidence), extra: true }) })
          .where("id", "=", id)
          .execute();
      if (part === "worker")
        await f.db.updateTable("jobs").set({ worker_id: null }).where("id", "=", id).execute();
      if (part === "cancel")
        await f.db.updateTable("jobs").set({ cancel_requested: 1 }).where("id", "=", id).execute();
      if (part === "error")
        await f.db
          .updateTable("jobs")
          .set({ error: JSON.stringify({ message: "failed" }) })
          .where("id", "=", id)
          .execute();
      if (part === "lease")
        await f.db
          .updateTable("jobs")
          .set({ lease_expires_at: new Date(Date.now() + 60_000).toISOString() })
          .where("id", "=", id)
          .execute();
      expect((await read(await capture([id]))).verifiedJobIds).toEqual([]);
    }
  );

  it.each(["payload", "result"] as const)(
    "requires the captured SQL unique-JSON flag for duplicate-key %s",
    async (column) => {
      const id = await enqueue();
      await f.db
        .updateTable("jobs")
        .set({ [column]: '{"duplicate":1,"duplicate":2}' })
        .where("id", "=", id)
        .execute();
      const [job] = await capture([id]);
      expect(job?.[`${column}_valid`]).toBe(0);
      expect((await read([job])).verifiedJobIds).toEqual([]);
    }
  );

  it("requires an exact matching event, and holds duplicate or malformed event correlation", async () => {
    const id = await enqueue();
    await new EventLog(f.db).append("music.title-copied", {
      resourceRef: `album:${evidence.bindings.request.albumId}`,
      correlationId: (
        await f.db
          .selectFrom("jobs")
          .select("correlation_id")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).correlation_id,
      jobId: id,
      payload: eventPayloadFor(evidence, id),
    });
    expect((await read(await capture([id]))).verifiedJobIds).toEqual([]);
    await f.db.deleteFrom("events").where("job_id", "=", id).execute();
    const job = (await capture([id]))[0]!;
    await new EventLog(f.db).append("music.title-copied", {
      resourceRef: `album:${evidence.bindings.request.albumId}`,
      correlationId: job.correlation_id,
      jobId: id,
      payload: eventPayloadFor(evidence, id),
    });
    await new EventLog(f.db).append("music.title-copied", {
      resourceRef: `album:${evidence.bindings.request.albumId}`,
      correlationId: job.correlation_id,
      jobId: id,
      payload: eventPayloadFor(evidence, id),
    });
    expect((await read(await capture([id]))).verifiedJobIds).toEqual([]);
  });

  it("rejects duplicate raw input IDs before parsing and bounds caller snapshots", async () => {
    const id = await enqueue();
    const [job] = await capture([id]);
    await expect(read([job, { ...job, payload: "{" }])).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      read([job], [evidence], { remainingRows: 1, remainingBytes: 1_048_576 })
    ).rejects.toMatchObject({ statusCode: 409 });
    await expect(
      read([job], [evidence], { remainingRows: 500, remainingBytes: 1 })
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("charges exact shared remaining budget and rejects an RC growth race before payload hydration", async () => {
    const id = await enqueue();
    const jobs = await capture([id]);
    const base = await read(jobs);
    await expect(
      read(jobs, [evidence], {
        remainingRows: base.consumed.rows,
        remainingBytes: base.consumed.bytes,
      })
    ).resolves.toEqual(base);
    await expect(
      read(jobs, [evidence], {
        remainingRows: base.consumed.rows - 1,
        remainingBytes: base.consumed.bytes,
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    let hydrated = false;
    const guarded = f.db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (result.rows.some((row) => row && typeof row === "object" && "payload" in row))
          hydrated = true;
        return result;
      },
    });
    const oversized = { ...jobs[0]!, payload: JSON.stringify({ padding: "x".repeat(1_048_576) }) };
    await expect(read([oversized], [evidence], fullBudget(), guarded)).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(hydrated).toBe(false);
  });

  it("accounts for a 50-record completed-evidence batch against the shared row budget", async () => {
    const id = await enqueue();
    const siblings = Array.from({ length: 49 }, () => {
      const request = {
        ...evidence.bindings.request,
        token: randomBytes(32).toString("hex"),
        expectedRevision: randomBytes(32).toString("hex"),
      };
      return {
        ...evidence,
        derivationId: `flac-title-${request.token}`,
        derivedFileAssetId: randomUUID(),
        bindings: parseV2Bindings({ ...evidence.bindings, request }),
      };
    });
    const batch = [evidence, ...siblings];
    const jobs = await capture([id]);
    const output = await read(jobs, batch, { remainingRows: 52, remainingBytes: 1_048_576 });
    expect(output.verifiedJobIds).toEqual([id]);
    expect(output.consumed.rows).toBe(52);
    await expect(
      read(jobs, batch, { remainingRows: 51, remainingBytes: 1_048_576 })
    ).rejects.toMatchObject({ statusCode: 409 });
  });

  it("uses its entry snapshot if caller arrays mutate while the event read awaits", async () => {
    const id = await enqueue();
    const jobs = await capture([id]);
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => (enter = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const waiting = f.db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (result.rows.some((row) => row && typeof row === "object" && "count" in row)) {
          enter();
          await gate;
        }
        return result;
      },
    });
    const pending = read(jobs, [evidence], fullBudget(), waiting);
    await entered;
    (jobs[0] as { payload: string }).payload = "{";
    release();
    expect((await pending).verifiedJobIds).toEqual([id]);
  });

  it("allows terminal duplicate idempotency keys for distinct successful jobs", async () => {
    const first = await enqueue();
    const second = await enqueue();
    expect(second).not.toBe(first);
    const output = await read(await capture([first, second]));
    expect(output.verifiedJobIds).toEqual([first, second].sort());
  });

  it("selects the matching evidence across multiple tracks in one rendition", async () => {
    const secondTrackId = randomUUID();
    await f.db
      .insertInto("tracks")
      .values({
        id: secondTrackId,
        album_edition_id: evidence.bindings.request.editionId,
        disc_number: 1,
        track_number: 2,
        title: "Second track",
        recording_external_id: null,
        duration_seconds: 60,
        monitored: 1,
      })
      .execute();
    const secondRequest = {
      ...evidence.bindings.request,
      trackId: secondTrackId,
      token: randomBytes(32).toString("hex"),
      expectedRevision: randomBytes(32).toString("hex"),
    };
    const secondEvidence = {
      derivationId: `flac-title-${secondRequest.token}`,
      sourceFileAssetId: evidence.sourceFileAssetId,
      derivedFileAssetId: randomUUID(),
      bindings: parseV2Bindings({
        ...evidence.bindings,
        request: secondRequest,
      }),
    };
    const firstJob = await enqueue();
    const secondJob = await enqueue("music.title-copy", secondRequest, secondEvidence);
    const output = await read(await capture([firstJob, secondJob]), [secondEvidence, evidence]);
    expect(output.verifiedJobIds).toEqual([firstJob, secondJob].sort());
  });

  it("accepts the canonical V2 MP3 tag-copy mode", async () => {
    const request = {
      ...evidence.bindings.request,
      mode: "mp3-tags" as const,
      token: randomBytes(32).toString("hex"),
      expectedRevision: randomBytes(32).toString("hex"),
    };
    const mp3Evidence = {
      ...evidence,
      derivationId: `flac-title-${request.token}`,
      derivedFileAssetId: randomUUID(),
      bindings: parseV2Bindings({ ...evidence.bindings, request }),
    };
    const id = await enqueue("music.title-copy", request, mp3Evidence);
    expect((await read(await capture([id]), [mp3Evidence])).verifiedJobIds).toEqual([id]);
  });

  it("does not verify unknown jobs or malformed completed origins", async () => {
    const unknown = await enqueue("music.title-copy-recover");
    const unknownRows = await capture([unknown]);
    expect((await read(unknownRows)).verifiedJobIds).toEqual([]);
    const id = await enqueue();
    const malformed = structuredClone(evidence);
    (
      malformed.bindings as { origin: { receiptChain: { chainDigest: string } } }
    ).origin.receiptChain.chainDigest = "z";
    expect((await read(await capture([id]), [malformed])).verifiedJobIds).toEqual([]);
    await expect(read(await capture([id]), [evidence, malformed])).rejects.toMatchObject({
      statusCode: 409,
    });
    const derivedDuplicate = {
      ...evidence,
      derivationId: `flac-title-${randomBytes(32).toString("hex")}`,
    };
    await expect(read(await capture([id]), [evidence, derivedDuplicate])).rejects.toMatchObject({
      statusCode: 409,
    });
  });
});
