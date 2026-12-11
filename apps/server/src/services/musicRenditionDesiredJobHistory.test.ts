import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sql, type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  MusicRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  withMusicRepresentationWrite,
} from "@mediarr/domain";
import { JobEngine } from "@mediarr/jobs";
import { inspectMusicRenditionDesiredJobHistory } from "./musicRenditionDesiredJobHistory.js";

describe.each(await testDialects())("Music desired job history [$name]", ({ create, name }) => {
  let ctx: TestDbContext, db: Db;
  let target: { albumIdentityId: string; editionId: string; representationId: string };
  beforeEach(async () => {
    ctx = await create();
    db = ctx.handle.db;
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Job history artist" });
    const album = await music.addAlbum(artist, {
      title: "Job history album",
      tracks: [{ disc: 1, track: 1, title: "One" }],
    });
    const root = await new RootFolderRepository(db).create({
      domain: "music",
      path: "/synthetic/history",
      label: "History",
    });
    const goal = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
    const profile = await new RepresentationProfileRepository(db).create({
      domain: "music",
      name: "History profile",
      slots: [
        {
          key: "primary",
          label: "Primary",
          rootFolderId: root,
          qualityProfileId: null,
          audioTarget: goal,
          clientTag: null,
          required: true,
        },
      ],
    });
    target = {
      albumIdentityId: album.albumId,
      editionId: album.editionId,
      representationId: randomUUID(),
    };
    await db
      .insertInto("music_representations")
      .values({
        id: target.representationId,
        edition_id: target.editionId,
        slot_key: "primary",
        profile_id: profile,
        root_folder_id: root,
        audio_target: JSON.stringify(goal),
        configuration_revision: "a".repeat(64),
        status: "prepared",
        created_at: new Date().toISOString(),
      })
      .execute();
  });
  afterEach(async () => ctx.cleanup());
  const read = (connection = db) => inspectMusicRenditionDesiredJobHistory(connection, target);
  const enqueue = (
    payload: unknown = { target },
    resourceRef = `music-rendition:${target.representationId}`
  ) => new JobEngine(db).enqueue("music.rendition.acquire", payload, { resourceRef });
  const finish = async (id: string) =>
    db
      .updateTable("jobs")
      .set({
        status: "succeeded",
        result: JSON.stringify({ status: "no-winner" }),
        finished_at: new Date().toISOString(),
      })
      .where("id", "=", id)
      .execute();

  it("reads all retained matching jobs, not only the latest, without writes or private payloads", async () => {
    const empty = await read();
    expect(empty).toMatchObject({ version: 1, target, settled: true, jobCount: 0, blockers: [] });
    const active = await enqueue();
    const recent = await enqueue();
    await finish(recent);
    const before = await db.selectFrom("jobs").selectAll().orderBy("id").execute();
    const pending = await read();
    expect(pending).toMatchObject({ settled: false, jobCount: 2, blockers: ["active_jobs"] });
    expect(JSON.stringify(pending)).not.toContain("payload");
    expect(await db.selectFrom("jobs").selectAll().orderBy("id").execute()).toEqual(before);
    await finish(active);
    const settled = await read();
    expect(settled.settled).toBe(true);
    expect(settled.revision).not.toBe(pending.revision);
    await db
      .updateTable("jobs")
      .set({ result: JSON.stringify({ status: "partial" }) })
      .where("id", "=", recent)
      .execute();
    expect((await read()).revision).not.toBe(settled.revision);
  });

  it("finds escaped nested witnesses despite a misleading resource reference", async () => {
    const id = await enqueue(
      { nested: [{ selected: target.representationId }] },
      `album:${randomUUID()}`
    );
    const row = await db
      .selectFrom("jobs")
      .select("payload")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    await db
      .updateTable("jobs")
      .set({ payload: row.payload.replaceAll("-", "\\u002d") })
      .where("id", "=", id)
      .execute();
    expect(await read()).toMatchObject({ settled: false, jobCount: 1, blockers: ["active_jobs"] });
  });

  it("ignores proven unrelated valid history, but holds opaque or leased history", async () => {
    const before = await read();
    const unrelated = await enqueue(
      { target: { representationId: randomUUID() } },
      `album:${randomUUID()}`
    );
    expect(await read()).toEqual(before);
    await db.updateTable("jobs").set({ payload: "{" }).where("id", "=", unrelated).execute();
    expect((await read()).settled).toBe(false);
    await db
      .updateTable("jobs")
      .set({
        payload: JSON.stringify({ target }),
        status: "failed",
        finished_at: new Date().toISOString(),
        lease_expires_at: "2026-10-20T00:00:00.000Z",
      })
      .where("id", "=", unrelated)
      .execute();
    expect(await read()).toMatchObject({ settled: false, blockers: ["retained_job_lease"] });
  });

  it.each(["missing-finish", "array-payload", "invalid-id"])(
    "holds malformed terminal %s job facts",
    async (kind) => {
      const id = await enqueue();
      await finish(id);
      if (kind === "missing-finish")
        await db.updateTable("jobs").set({ finished_at: null }).where("id", "=", id).execute();
      if (kind === "array-payload")
        await db.updateTable("jobs").set({ payload: "[]" }).where("id", "=", id).execute();
      if (kind === "invalid-id")
        await db.updateTable("jobs").set({ id: "invalid-job-id" }).where("id", "=", id).execute();
      expect(await read()).toMatchObject({
        settled: false,
        jobCount: 1,
        blockers: ["job_history_requires_review"],
      });
    }
  );

  it("rejects the aggregate evidence budget before hydrating job payloads", async () => {
    for (let index = 0; index < 6; index++) await enqueue({ target, padding: "x".repeat(200_000) });
    let hydrated = false;
    const guarded = db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (result.rows.some((row) => row && typeof row === "object" && "payload" in row))
          hydrated = true;
        return result;
      },
    });
    await expect(read(guarded)).rejects.toMatchObject({ statusCode: 409 });
    expect(hydrated).toBe(false);
  });

  it.each(["payload", "result"] as const)(
    "holds duplicate-key %s evidence instead of discarding an overwritten witness",
    async (column) => {
      const id = await enqueue({ unrelated: true }, `album:${randomUUID()}`);
      await finish(id);
      await db
        .updateTable("jobs")
        .set({ [column]: `{"scope":"${target.representationId}","scope":"unrelated"}` })
        .where("id", "=", id)
        .execute();
      expect(await read()).toMatchObject({
        settled: false,
        jobCount: 1,
        blockers: ["job_history_requires_review"],
      });
    }
  );

  it("does not silently truncate a retained history above 500 jobs", async () => {
    const id = await enqueue();
    const original = await db
      .selectFrom("jobs")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    for (let offset = 0; offset < 500; offset += 100)
      await db
        .insertInto("jobs")
        .values(Array.from({ length: 100 }, () => ({ ...original, id: randomUUID() })))
        .execute();
    await expect(read()).rejects.toMatchObject({ statusCode: 409 });
  });

  it("guards an admitted RC projection when evidence grows after its SQL preflight", async () => {
    const ids: string[] = [];
    for (let index = 0; index < 6; index++) ids.push(await enqueue());
    const before = await db.selectFrom("jobs").selectAll().orderBy("id").execute();
    let current: Db | undefined,
      changed = false,
      hydratedBytes = 0;
    const guarded = db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (
          current &&
          !changed &&
          result.rows.some(
            (row) => row && typeof row === "object" && "bytes" in row && "safe" in row
          )
        ) {
          changed = true;
          await current
            .updateTable("jobs")
            .set({ payload: JSON.stringify({ target, padding: "x".repeat(200_000) }) })
            .where("id", "in", ids)
            .execute();
        }
        for (const row of result.rows)
          if (row && typeof row === "object" && "payload" in row && typeof row.payload === "string")
            hydratedBytes += Buffer.byteLength(row.payload);
        return result;
      },
    });
    await expect(
      withMusicRepresentationWrite(
        guarded,
        {
          albumId: target.albumIdentityId,
          editionId: target.editionId,
          representationId: target.representationId,
        },
        async (trx) => {
          current = trx;
          return read(trx);
        }
      )
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(changed).toBe(true);
    expect(hydratedBytes).toBe(0);
    expect(await db.selectFrom("jobs").selectAll().orderBy("id").execute()).toEqual(before);
  });
  it("rejects cross-edition scope and only borrows an admitted write transaction", async () => {
    await expect(
      inspectMusicRenditionDesiredJobHistory(db, { ...target, editionId: randomUUID() })
    ).rejects.toMatchObject({ statusCode: 404 });
    const before = await read();
    const admitted = await withMusicRepresentationWrite(
      db,
      {
        albumId: target.albumIdentityId,
        editionId: target.editionId,
        representationId: target.representationId,
      },
      read
    );
    expect(admitted).toEqual(before);
    if (name === "postgres")
      await db
        .transaction()
        .setIsolationLevel("read committed")
        .execute(async (trx) => {
          await expect(read(trx)).rejects.toMatchObject({ statusCode: 409 });
        });
  });

  if (name === "sqlite")
    it("does not decode a BLOB job payload as trusted JSON", async () => {
      const id = await enqueue();
      await sql`update jobs set payload = cast(${JSON.stringify({ target })} as blob) where id = ${id}`.execute(
        db
      );
      await expect(read()).rejects.toMatchObject({ statusCode: 409 });
    });
});
