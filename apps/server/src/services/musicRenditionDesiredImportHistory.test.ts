import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { testDialects } from "@mediarr/database/testing";
import { sql, type Db } from "@mediarr/database";
import { MusicRepository, withMusicRepresentationWrite } from "@mediarr/domain";
import { createMusicDesiredFixture } from "../../test-fixtures/music-rendition-desired.js";
import {
  inspectMusicRenditionDesiredImportHistory,
  readMusicRenditionDesiredTransferReceipts,
} from "./musicRenditionDesiredImportHistory.js";

describe.each(await testDialects())("Music desired import history [$name]", ({ create, name }) => {
  let f: Awaited<ReturnType<typeof createMusicDesiredFixture>>;
  beforeEach(async () => {
    f = await createMusicDesiredFixture(create);
  });
  afterEach(async () => f?.cleanup());
  const read = () => inspectMusicRenditionDesiredImportHistory(f.db, f.target);
  it("accepts an original desired V3 import without confusing its root with the prepared root", async () => {
    const transfer = await f.desiredTransferFile();
    const marker = await f.db
      .selectFrom("music_import_fulfillments")
      .selectAll()
      .executeTakeFirstOrThrow();
    const retained = JSON.parse(marker.payload);
    expect(retained.version).toBe(3);
    expect(retained.libraryRoot).toBe(transfer.binding.root.path);
    expect(retained.libraryRoot).not.toBe(f.library);
    const before = await f.db.selectFrom("music_import_fulfillments").selectAll().execute();
    const result = await readMusicRenditionDesiredTransferReceipts(f.db, f.target);
    expect(result.assessment).toMatchObject({ settled: true, importCount: 1, blockers: [] });
    expect(result.receipts).toHaveLength(1);
    expect(result.receipts[0]).toMatchObject({
      transferId: transfer.id,
      representationId: f.target.representationId,
      trackId: transfer.binding.track.id,
    });
    expect(await f.db.selectFrom("music_import_fulfillments").selectAll().execute()).toEqual(
      before
    );
    const admitted = await withMusicRepresentationWrite(
      f.db,
      {
        albumId: f.target.albumIdentityId,
        editionId: f.target.editionId,
        representationId: f.target.representationId,
      },
      (trx) => readMusicRenditionDesiredTransferReceipts(trx, f.target)
    );
    expect(admitted).toEqual(result);
    expect(await readFile(retained.source)).toEqual(f.bytes);
    expect(await readFile(retained.fulfillment.file)).toEqual(f.bytes);
  });
  it.each([
    "binding",
    "integrity",
    "correlation",
    "codec",
    "library-root",
    "registered-root",
    "missing-transfer",
    "peer",
  ])("holds desired import history with changed %s evidence", async (kind) => {
    const transfer = await f.desiredTransferFile();
    const marker = await f.db
      .selectFrom("music_import_fulfillments")
      .selectAll()
      .executeTakeFirstOrThrow();
    const payload = JSON.parse(marker.payload);
    if (kind === "binding") payload.desiredBinding.revision = "f".repeat(64);
    if (kind === "integrity") payload.transferIntegrity = "f".repeat(64);
    if (kind === "correlation")
      payload.transferCorrelationId = `music-rendition-desired-job:${randomUUID()}`;
    if (kind === "codec") payload.fulfillment.codec = "mp3";
    if (kind === "library-root") payload.libraryRoot = f.library;
    if (kind === "registered-root")
      await f.db
        .updateTable("root_folders")
        .set({ path: path.join(f.directory, "relocated-desired-music") })
        .where("id", "=", transfer.binding.root.id)
        .execute();
    if (kind === "missing-transfer")
      await f.db.deleteFrom("soulseek_transfers").where("id", "=", transfer.id).execute();
    if (kind === "peer")
      await f.db
        .updateTable("soulseek_transfers")
        .set({ username: "different-peer" })
        .where("id", "=", transfer.id)
        .execute();
    await f.db
      .updateTable("music_import_fulfillments")
      .set({ payload: JSON.stringify(payload) })
      .where("plan_id", "=", marker.plan_id)
      .execute();
    expect(await read()).toMatchObject({
      settled: false,
      blockers: ["import_history_requires_review"],
    });
  });
  it.each(["rows", "bytes"] as const)(
    "respects its composer's remaining %s budget before payload hydration",
    async (kind) => {
      await f.importFile();
      let payloadRead = false;
      const guarded = f.db.withPlugin({
        transformQuery: ({ node }) => node,
        transformResult: async ({ result }) => {
          if (result.rows.some((row) => row && typeof row === "object" && "payload" in row))
            payloadRead = true;
          return result;
        },
      });
      await expect(
        readMusicRenditionDesiredTransferReceipts(guarded, f.target, {
          remainingRows: kind === "rows" ? 0 : 500,
          remainingBytes: kind === "bytes" ? 0 : 1048576,
        })
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(payloadRead).toBe(false);
    }
  );
  it("captures actual completed immutable imports without changing recipes or media", async () => {
    expect(await read()).toMatchObject({ settled: true, importCount: 0, blockers: [] });
    expect((await f.importFile()).status).toBe("imported");
    const before = await f.db.selectFrom("music_import_fulfillments").selectAll().execute();
    const asset = await f.db.selectFrom("file_assets").select("path").executeTakeFirstOrThrow();
    const originalBytes = await readFile(asset.path);
    const completed = await read();
    expect(completed).toMatchObject({ settled: true, importCount: 1, blockers: [] });
    expect(JSON.stringify(completed)).not.toContain(f.directory);
    expect(await f.db.selectFrom("music_import_fulfillments").selectAll().execute()).toEqual(
      before
    );
    const admitted = await withMusicRepresentationWrite(
      f.db,
      {
        albumId: f.target.albumIdentityId,
        editionId: f.target.editionId,
        representationId: f.target.representationId,
      },
      (trx) => inspectMusicRenditionDesiredImportHistory(trx, f.target)
    );
    expect(admitted).toEqual(completed);
    expect(await readFile(asset.path)).toEqual(originalBytes);
  });
  it("accepts a genuine completed V1 import retained before rendition preparation", async () => {
    const legacy = await createMusicDesiredFixture(create, true);
    try {
      const marker = await legacy.db
        .selectFrom("music_import_fulfillments")
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(JSON.parse(marker.payload).version).toBe(1);
      expect(await legacy.db.selectFrom("music_rendition_imports").selectAll().execute()).toEqual(
        []
      );
      expect(
        await inspectMusicRenditionDesiredImportHistory(legacy.db, legacy.target)
      ).toMatchObject({ settled: true, importCount: 1, blockers: [] });
      const music = new MusicRepository(legacy.db);
      const artist = await music.createArtist({ name: "Foreign historical artist" });
      const foreign = await music.addAlbum(artist, {
        title: "Foreign historical album",
        tracks: [{ disc: 1, track: 1, title: "Foreign", durationSeconds: 60 }],
      });
      const track = await legacy.db
        .selectFrom("tracks")
        .select("id")
        .where("album_edition_id", "=", foreign.editionId)
        .executeTakeFirstOrThrow();
      const payload = JSON.parse(marker.payload);
      payload.binding.tracks.push({
        id: track.id,
        discNumber: 1,
        trackNumber: 2,
        title: "Foreign",
        durationSeconds: 60,
      });
      await legacy.db
        .updateTable("music_import_fulfillments")
        .set({ payload: JSON.stringify(payload) })
        .where("plan_id", "=", marker.plan_id)
        .execute();
      expect(
        (await inspectMusicRenditionDesiredImportHistory(legacy.db, legacy.target)).settled
      ).toBe(false);
    } finally {
      await legacy.cleanup();
    }
  });
  it.each(["root", "prepared-revision", "goal", "source-root"])(
    "holds retained V2 %s drift",
    async (kind) => {
      expect((await f.importFile()).status).toBe("imported");
      const row = await f.db
        .selectFrom("music_import_fulfillments")
        .selectAll()
        .executeTakeFirstOrThrow();
      const payload = JSON.parse(row.payload);
      if (kind === "root") payload.binding.root.id = randomUUID();
      if (kind === "prepared-revision")
        payload.binding.preparedConfigurationRevision = "b".repeat(64);
      if (kind === "goal")
        payload.binding.audioGoal = { version: 1, tier: "lossless", codec: "alac" };
      if (kind === "source-root") {
        payload.binding.root.path += "/other";
        payload.libraryRoot = payload.binding.root.path;
      }
      await f.db
        .updateTable("music_import_fulfillments")
        .set({ payload: JSON.stringify(payload) })
        .execute();
      expect((await read()).settled).toBe(false);
    }
  );
  it("rejects duplicate-key prepared goals rather than trusting their last value", async () => {
    expect((await f.importFile()).status).toBe("imported");
    await f.db
      .updateTable("music_representations")
      .set({ audio_target: '{"version":1,"tier":"lossy","tier":"lossless","codec":"flac"}' })
      .execute();
    await expect(read()).rejects.toMatchObject({ statusCode: 409 });
  });
  it("does not hydrate current catalogue cells while inspecting historical import facts", async () => {
    expect((await f.importFile()).status).toBe("imported");
    await f.db
      .updateTable("tracks")
      .set({ title: "x".repeat(2_000_000) })
      .execute();
    let hydrated = false;
    const guarded = f.db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (
          result.rows.some(
            (row) =>
              row &&
              typeof row === "object" &&
              "title" in row &&
              typeof row.title === "string" &&
              Buffer.byteLength(row.title) > 8192
          )
        )
          hydrated = true;
        return result;
      },
    });
    const historical = await inspectMusicRenditionDesiredImportHistory(guarded, f.target);
    expect(hydrated).toBe(false);
    expect(historical.settled).toBe(true);
  });
  it.each(["profileId", "slotKey"] as const)(
    "refuses shape-valid immutable V2 %s corruption",
    async (field) => {
      expect((await f.importFile()).status).toBe("imported");
      const row = await f.db
        .selectFrom("music_import_fulfillments")
        .selectAll()
        .executeTakeFirstOrThrow();
      const payload = JSON.parse(row.payload);
      payload.binding[field] = field === "profileId" ? randomUUID() : "wrong-slot";
      await f.db
        .updateTable("music_import_fulfillments")
        .set({ payload: JSON.stringify(payload) })
        .execute();
      expect((await read()).settled).toBe(false);
    }
  );
  it("does not reuse a failed journal's unspent budget for later hydration", async () => {
    expect((await f.importFile()).status).toBe("imported");
    const intent = await f.db
      .selectFrom("music_import_fulfillments")
      .selectAll()
      .executeTakeFirstOrThrow();
    const anchor = await f.db
      .selectFrom("music_rendition_imports")
      .selectAll()
      .executeTakeFirstOrThrow();
    const plan = await f.db.selectFrom("import_plans").selectAll().executeTakeFirstOrThrow();
    const steps = await f.db.selectFrom("file_operations").selectAll().execute();
    const id = randomUUID();
    await f.db
      .insertInto("import_plans")
      .values({ ...plan, id, plan: JSON.stringify({ ...JSON.parse(plan.plan), id }) })
      .execute();
    await f.db
      .insertInto("music_import_fulfillments")
      .values({ ...intent, plan_id: id })
      .execute();
    await f.db
      .insertInto("music_rendition_imports")
      .values({ ...anchor, plan_id: id })
      .execute();
    await f.db
      .insertInto("file_operations")
      .values(steps.map((step) => ({ ...step, id: randomUUID(), plan_id: id })))
      .execute();
    for (const row of await f.db.selectFrom("import_plans").selectAll().execute())
      await f.db
        .updateTable("import_plans")
        .set({ plan: JSON.stringify({ ...JSON.parse(row.plan), padding: "x".repeat(600_000) }) })
        .where("id", "=", row.id)
        .execute();
    await sql`update file_operations set step_index = step_index + 10`.execute(f.db);
    let hydratedBytes = 0;
    const guarded = f.db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        for (const row of result.rows)
          if (row && typeof row === "object" && "plan" in row && typeof row.plan === "string")
            hydratedBytes += Buffer.byteLength(row.plan);
        return result;
      },
    });
    expect((await inspectMusicRenditionDesiredImportHistory(guarded, f.target)).settled).toBe(
      false
    );
    expect(hydratedBytes).toBeLessThanOrEqual(1048576);
  });
  it("applies the 500-row cap across intents and anchors together before hydrating excess", async () => {
    expect((await f.importFile()).status).toBe("imported");
    const intent = await f.db
      .selectFrom("music_import_fulfillments")
      .selectAll()
      .executeTakeFirstOrThrow();
    const anchor = await f.db
      .selectFrom("music_rendition_imports")
      .selectAll()
      .executeTakeFirstOrThrow();
    const plan = await f.db.selectFrom("import_plans").selectAll().executeTakeFirstOrThrow();
    const ids = Array.from({ length: 250 }, () => randomUUID());
    await f.db
      .insertInto("import_plans")
      .values(ids.map((id) => ({ ...plan, id })))
      .execute();
    await f.db
      .insertInto("music_import_fulfillments")
      .values(ids.map((id) => ({ ...intent, plan_id: id, payload: "{}" })))
      .execute();
    await f.db
      .insertInto("music_rendition_imports")
      .values(ids.map((id) => ({ ...anchor, plan_id: id })))
      .execute();
    let hydratedRows = 0;
    const guarded = f.db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (
          result.rows.some(
            (row) =>
              row && typeof row === "object" && ("payload" in row || "representation_id" in row)
          )
        )
          hydratedRows += result.rows.length;
        return result;
      },
    });
    await expect(
      inspectMusicRenditionDesiredImportHistory(guarded, f.target)
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(hydratedRows).toBeLessThanOrEqual(500);
  });
  it.each(["pending", "execution", "journal", "receipt", "anchor", "payload", "timestamp"])(
    "holds unresolved %s without dropping a retained recipe",
    async (kind) => {
      expect((await f.importFile()).status).toBe("imported");
      const row = await f.db
        .selectFrom("music_import_fulfillments")
        .selectAll()
        .executeTakeFirstOrThrow();
      if (kind === "pending")
        await f.db.updateTable("music_import_fulfillments").set({ status: "pending" }).execute();
      if (kind === "execution")
        await f.db
          .updateTable("music_import_fulfillments")
          .set({
            execution_token: "retained-token",
            execution_owner: "retained-owner",
            execution_phase: "metadata",
          })
          .execute();
      if (kind === "journal")
        await f.db
          .updateTable("import_plans")
          .set({ status: "needs_review" })
          .where("id", "=", row.plan_id)
          .execute();
      if (kind === "receipt")
        await f.db
          .updateTable("file_operations")
          .set({ expected: "{}" })
          .where("plan_id", "=", row.plan_id)
          .execute();
      if (kind === "anchor")
        await f.db
          .deleteFrom("music_rendition_imports")
          .where("plan_id", "=", row.plan_id)
          .execute();
      if (kind === "payload")
        await f.db
          .updateTable("music_import_fulfillments")
          .set({ payload: `{"version":2,"version":1}` })
          .execute();
      if (kind === "timestamp")
        await f.db
          .updateTable("music_import_fulfillments")
          .set({ completed_at: "invalid" })
          .execute();
      const before = await f.db.selectFrom("music_import_fulfillments").selectAll().execute();
      expect((await read()).settled).toBe(false);
      expect(await f.db.selectFrom("music_import_fulfillments").selectAll().execute()).toEqual(
        before
      );
    }
  );
  it("pins admitted RC payload sizes across preflight and hydration", async () => {
    expect((await f.importFile()).status).toBe("imported");
    const before = await f.db.selectFrom("music_import_fulfillments").selectAll().execute();
    let current: Db | undefined,
      changed = false,
      hydrated = false;
    const guarded = f.db.withPlugin({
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
            .updateTable("music_import_fulfillments")
            .set({ payload: "x".repeat(300_000) })
            .execute();
        }
        if (
          result.rows.some(
            (row) =>
              row &&
              typeof row === "object" &&
              "payload" in row &&
              typeof row.payload === "string" &&
              Buffer.byteLength(row.payload) > 262144
          )
        )
          hydrated = true;
        return result;
      },
    });
    await expect(
      withMusicRepresentationWrite(
        guarded,
        {
          albumId: f.target.albumIdentityId,
          editionId: f.target.editionId,
          representationId: f.target.representationId,
        },
        async (trx) => {
          current = trx;
          return inspectMusicRenditionDesiredImportHistory(trx, f.target);
        }
      )
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(changed).toBe(true);
    expect(hydrated).toBe(false);
    expect(await f.db.selectFrom("music_import_fulfillments").selectAll().execute()).toEqual(
      before
    );
  });
  it("bounds payloads before hydration and rejects cross-edition targets", async () => {
    expect((await f.importFile()).status).toBe("imported");
    await f.db
      .updateTable("music_import_fulfillments")
      .set({ payload: "x".repeat(262145) })
      .execute();
    let hydrated = false;
    const guarded = f.db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (result.rows.some((row) => row && typeof row === "object" && "payload" in row))
          hydrated = true;
        return result;
      },
    });
    await expect(
      inspectMusicRenditionDesiredImportHistory(guarded, f.target)
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(hydrated).toBe(false);
    await expect(
      inspectMusicRenditionDesiredImportHistory(f.db, {
        ...f.target,
        editionId: "00000000-0000-4000-8000-000000000000",
      })
    ).rejects.toMatchObject({ statusCode: 404 });
  });
  if (name === "sqlite")
    it("refuses non-text import payload cells before hydration", async () => {
      expect((await f.importFile()).status).toBe("imported");
      await sql`update music_import_fulfillments set payload = cast('{}' as blob)`.execute(f.db);
      await expect(read()).rejects.toMatchObject({ statusCode: 409 });
    });
});
