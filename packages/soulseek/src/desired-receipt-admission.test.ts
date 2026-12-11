import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sql, type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  MusicRepository,
  PolicyRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import { RemotePathMapper } from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { captureMusicRenditionBinding, type MusicRenditionBinding } from "./rendition-binding.js";
import { captureMusicDesiredRenditionBinding } from "./desired-rendition-binding.js";
import {
  readMusicRenditionDesiredAssignment,
  saveMusicRenditionDesiredAssignment,
} from "./rendition-desired-assignment.js";
import {
  parseDesiredRenditionTransferEnvelope,
  serializeDesiredRenditionTransferEnvelope,
} from "./desired-rendition-transfer-envelope.js";
import { SoulseekMusicImport } from "./import.js";
import {
  MAX_DESIRED_RECEIPT_ADMISSIONS,
  captureDesiredReceiptAdmission,
  verifyDesiredReceiptAdmission,
  verifyDesiredReceiptAdmissions,
  withinDesiredReceiptAdmissionBudget,
  type DesiredReceiptAdmission,
} from "./desired-receipt-admission.js";

describe.each(await testDialects())("desired receipt admission [$name]", ({ name, create }) => {
  let ctx: TestDbContext, db: Db, temp: string, transferId: string, file: string;
  let binding: MusicRenditionBinding;
  const bytes = Buffer.from("synthetic desired receipt MP3 content");
  const originalReconcile = SoulseekMusicImport.prototype.reconcileDesiredRenditionTransfer;
  const intercept = (read: (connection: Db) => Promise<void>) =>
    vi
      .spyOn(SoulseekMusicImport.prototype, "reconcileDesiredRenditionTransfer")
      .mockImplementation(async function (this: SoulseekMusicImport, input) {
        await read((this as unknown as { db: Db }).db);
        return originalReconcile.call(this, input);
      });

  async function importTrack(number: number) {
    const track = binding.tracks.find((track) => track.trackNumber === number)!;
    const desired = await captureMusicDesiredRenditionBinding(db, {
      target: {
        albumIdentityId: binding.albumIdentityId,
        editionId: binding.editionId,
        representationId: binding.representationId,
      },
      preparedBinding: binding,
      track,
    });
    const filename = `${String(number).padStart(2, "0")} ${track.title}.mp3`;
    const raw = serializeDesiredRenditionTransferEnvelope(desired, {
      id: "peer",
      username: "synthetic",
      online: true,
      hasFreeUploadSlot: true,
      uploadSpeed: 1000,
      queueLength: 0,
      folder: "@@/Album",
      files: [{ filename: `@@/Album/${filename}`, sizeBytes: bytes.length, extension: "mp3" }],
      totalSizeBytes: bytes.length,
      audioFileCount: 1,
      observedAt: new Date().toISOString(),
    });
    const envelope = parseDesiredRenditionTransferEnvelope(raw);
    const id = randomUUID(),
      now = new Date().toISOString();
    await db
      .insertInto("soulseek_transfers")
      .values({
        id,
        resource_ref: `music-rendition-desired:${binding.representationId}`,
        album_identity_id: binding.albumIdentityId,
        snapshot_id: null,
        username: "synthetic",
        candidate: raw,
        state: "completed",
        completed_path: envelope.destination,
        error: null,
        correlation_id: `music-rendition-desired-job:${randomUUID()}`,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const source = path.join(temp, "downloads", envelope.destination, filename);
    await mkdir(path.dirname(source), { recursive: true });
    await writeFile(source, bytes);
    const importer = new SoulseekMusicImport(db, {
      musicLibraryRoot: desired.root.path,
      pathMapper: new RemotePathMapper([
        { remotePrefix: path.join(temp, "downloads"), localPrefix: path.join(temp, "downloads") },
      ]),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
      ffprobeRunner: async () =>
        JSON.stringify({
          format: { format_name: "mp3", duration: number === 1 ? "60" : "90" },
          streams: [{ codec_type: "audio", codec_name: "mp3", channels: 2 }],
        }),
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: async () => mintTestCapability("DB_MUTATE", "test.receipt-admission"),
    });
    const result = await importer.importDesiredRenditionTransfer({ transferId: id });
    expect(result.status, result.reason ?? "").toBe("imported");
    return { id, file: result.fulfilled[0]!.file };
  }

  beforeEach(async () => {
    ctx = await create();
    db = ctx.handle.db;
    temp = await mkdtemp(path.join(tmpdir(), "mediarr-receipt-admission-"));
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Desired artist" });
    const album = await music.addAlbum(artist, {
      title: "Desired album",
      tracks: Array.from({ length: 34 }, (_, index) => ({
        disc: 1,
        track: index + 1,
        title: `Track ${index + 1}`,
        durationSeconds: index === 0 ? 60 : 90,
      })),
    });
    const roots = new RootFolderRepository(db),
      profiles = new RepresentationProfileRepository(db);
    const preparedRoot = await roots.create({
      domain: "music",
      path: path.join(temp, "prepared"),
      label: "Prepared",
    });
    const desiredRoot = await roots.create({
      domain: "music",
      path: path.join(temp, "desired"),
      label: "Desired",
    });
    const flac = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
    const mp3 = { version: 1 as const, tier: "lossy" as const, codec: "mp3" };
    const slots = (rootFolderId: string, audioTarget: typeof flac | typeof mp3) => [
      {
        key: "primary",
        label: "Primary",
        rootFolderId,
        audioTarget,
        qualityProfileId: null,
        clientTag: "music",
        required: true,
      },
    ];
    const profile = await profiles.create({
      domain: "music",
      name: "Prepared",
      slots: slots(preparedRoot, flac),
    });
    const desiredProfile = await profiles.create({
      domain: "music",
      name: "Desired",
      slots: slots(desiredRoot, mp3),
    });
    const target = {
      albumIdentityId: album.albumId,
      editionId: album.editionId,
      representationId: randomUUID(),
    };
    await db
      .insertInto("music_representations")
      .values({
        id: target.representationId,
        edition_id: album.editionId,
        profile_id: profile,
        root_folder_id: preparedRoot,
        slot_key: "primary",
        audio_target: JSON.stringify(flac),
        configuration_revision: "a".repeat(64),
        status: "prepared",
        created_at: new Date().toISOString(),
      })
      .execute();
    await new PolicyRepository(db).setFields(
      { scopeType: "library", scopeId: desiredRoot },
      { minFormatTier: "lossy" }
    );
    const assignment = await readMusicRenditionDesiredAssignment(db, target);
    await saveMusicRenditionDesiredAssignment(
      db,
      target,
      {
        expectedRevision: assignment.revision,
        assignment: { profileId: desiredProfile, rootFolderId: desiredRoot, audioTarget: mp3 },
      },
      async () => {}
    );
    binding = await captureMusicRenditionBinding(db, target);
    const imported = await importTrack(1);
    transferId = imported.id;
    file = imported.file;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx?.cleanup();
    if (temp) await rm(temp, { recursive: true, force: true });
  });

  it("captures real original receipts and batches two histories in exactly one SQL statement", async () => {
    const first = await captureDesiredReceiptAdmission(db, transferId);
    expect(first).not.toBeNull();
    const second = await importTrack(2);
    const next = await captureDesiredReceiptAdmission(db, second.id);
    expect(next).not.toBeNull();
    await db.transaction().execute(async (trx) => {
      const connection = await trx
        .getExecutor()
        .provideConnection(async (connection) => connection);
      const spy = vi.spyOn(connection, "executeQuery");
      try {
        expect(await verifyDesiredReceiptAdmissions(trx, [first!, next!])).toBe(true);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[0]![0].sql).toContain("union all");
      } finally {
        spy.mockRestore();
      }
    });
    expect(await readFile(file)).toEqual(bytes);
  });

  it("verifies 34 distinct original receipts in one snapshot and detects the last track drifting", async () => {
    const ids = [transferId];
    for (let number = 2; number <= 34; number++) ids.push((await importTrack(number)).id);
    const proofs: DesiredReceiptAdmission[] = [];
    for (const id of ids) {
      const proof = await captureDesiredReceiptAdmission(db, id);
      expect(proof, `capture ${id}`).not.toBeNull();
      proofs.push(proof!);
    }
    expect(new Set(ids).size).toBe(34);
    await db.transaction().execute(async (trx) => {
      const connection = await trx
        .getExecutor()
        .provideConnection(async (connection) => connection);
      const spy = vi.spyOn(connection, "executeQuery");
      try {
        expect(await verifyDesiredReceiptAdmission(trx, proofs[0]!)).toBe(true);
        const singleReads = spy.mock.calls[0]![0].sql.match(/as materialized/g)!.length;
        spy.mockClear();
        const beforeBatchRss = process.memoryUsage().rss;
        expect(await verifyDesiredReceiptAdmissions(trx, proofs)).toBe(true);
        if (name === "sqlite" && process.platform === "linux") {
          // SQL preparation allocates native memory outside V8's heap limit. Keep
          // headroom above the measured ~315 MiB whole-query growth, while rejecting
          // the former ~3 GiB amplification. This measures retained RSS, not peak memory.
          expect(
            process.memoryUsage().rss - beforeBatchRss,
            "34-receipt snapshot verification must bound native SQLite memory growth"
          ).toBeLessThanOrEqual(512 * 1_048_576);
        }
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[0]![0].sql.match(/as materialized/g)!.length).toBeLessThan(
          singleReads * 34
        );
        expect(spy.mock.calls[0]![0].parameters.length).toBeLessThanOrEqual(16_000);
        expect(Buffer.byteLength(spy.mock.calls[0]![0].sql)).toBeLessThanOrEqual(4 * 1_048_576);
      } finally {
        spy.mockRestore();
      }
      await trx
        .updateTable("music_import_fulfillments")
        .set({ completed_at: null })
        .where("transfer_id", "=", ids[33]!)
        .execute();
      expect(await verifyDesiredReceiptAdmissions(trx, proofs)).toBe(false);
    });
    // 33 real journaled imports take ~130s alone; the 4-worker canonical suite needs headroom.
  }, 600_000);

  it("rejects histories above the explicit 500 bound before reading proof slots", async () => {
    expect(MAX_DESIRED_RECEIPT_ADMISSIONS).toBe(500);
    const oversized = new Array<DesiredReceiptAdmission>(MAX_DESIRED_RECEIPT_ADMISSIONS + 1);
    const readSlot = vi.fn(() => {
      throw new Error("must check history size first");
    });
    Object.defineProperty(oversized, 0, { get: readSlot });
    expect(await verifyDesiredReceiptAdmissions(db, oversized)).toBe(false);
    expect(readSlot).not.toHaveBeenCalled();
  });

  it.each(["sql", "parameters", "payload"])(
    "rejects combined %s overflow before executing any SQL",
    async (kind) => {
      let index = 0;
      let keys: string[] = [];
      intercept(async (connection) => {
        if (kind === "sql")
          await sql.raw(`select ${index} as bounded${" ".repeat(600_000)}`).execute(connection);
        if (kind === "parameters")
          await sql`select ${index} as bounded where ${0} in (${sql.join(Array.from({ length: 2100 }, (_, i) => sql`${i}`))})`.execute(
            connection
          );
        if (kind === "payload")
          await connection
            .selectFrom("app_settings")
            .select("value")
            .where("key", "in", keys)
            .execute();
      });
      const proofs: DesiredReceiptAdmission[] = [];
      const count = kind === "sql" ? 7 : kind === "parameters" ? 8 : 2;
      for (; index < count; index++) {
        if (kind === "payload") {
          keys = Array.from({ length: 12 }, (_, row) => `admission-overflow-${index}-${row}`);
          await db
            .insertInto("app_settings")
            .values(
              keys.map((key) => ({
                key,
                value: key.padEnd(750_000, "x"),
                updated_at: new Date().toISOString(),
              }))
            )
            .execute();
        }
        const proof = await captureDesiredReceiptAdmission(db, transferId);
        expect(proof, `${kind} capture ${index}`).not.toBeNull();
        proofs.push(proof!);
      }
      expect(await verifyDesiredReceiptAdmission(db, proofs[0]!)).toBe(true);
      await db.transaction().execute(async (trx) => {
        const connection = await trx
          .getExecutor()
          .provideConnection(async (connection) => connection);
        const spy = vi.spyOn(connection, "executeQuery");
        try {
          expect(await verifyDesiredReceiptAdmissions(trx, proofs)).toBe(false);
          expect(spy).not.toHaveBeenCalled();
        } finally {
          spy.mockRestore();
        }
      });
    }
  );

  it("does not merge different parameters or conflicting expectations", async () => {
    let key = "admission-first";
    intercept(async (connection) => {
      await sql`select value from app_settings where key = ${key}`.execute(connection);
    });
    const first = await captureDesiredReceiptAdmission(db, transferId);
    key = "admission-second";
    const second = await captureDesiredReceiptAdmission(db, transferId);
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(await verifyDesiredReceiptAdmissions(db, [first!, second!])).toBe(true);
    await db
      .insertInto("app_settings")
      .values({
        key,
        value: "now present",
        updated_at: new Date().toISOString(),
      })
      .execute();
    expect(await verifyDesiredReceiptAdmissions(db, [first!, second!])).toBe(false);
    const changed = await captureDesiredReceiptAdmission(db, transferId);
    expect(changed).not.toBeNull();
    expect(await verifyDesiredReceiptAdmission(db, changed!)).toBe(true);
    expect(await verifyDesiredReceiptAdmissions(db, [second!, changed!])).toBe(false);
  });

  it("bounds serialized Unicode and escaped JSON before driver hydration", async () => {
    await db
      .insertInto("app_settings")
      .values({
        key: "admission-unicode",
        value: "\u0001".repeat(150_000),
        updated_at: new Date().toISOString(),
      })
      .execute();
    intercept(async (connection) => {
      await connection
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", "admission-unicode")
        .execute();
    });
    const proof = await captureDesiredReceiptAdmission(db, transferId);
    expect(proof).not.toBeNull();
    await db
      .updateTable("app_settings")
      .set({ value: "\u20ac".repeat(200_000) + "\u0001".repeat(100_000) })
      .where("key", "=", "admission-unicode")
      .execute();
    await db.transaction().execute(async (trx) => {
      const connection = await trx
        .getExecutor()
        .provideConnection(async (connection) => connection);
      const spy = vi.spyOn(connection, "executeQuery");
      try {
        expect(await verifyDesiredReceiptAdmission(trx, proof!)).toBe(false);
        expect(spy).toHaveBeenCalledTimes(1);
        const result = await spy.mock.results[0]!.value;
        expect(result.rows.some((row: { payload: string | null }) => row.payload === null)).toBe(
          true
        );
      } finally {
        spy.mockRestore();
      }
    });
  });

  it("bounds retained observations incrementally across individually valid proofs", async () => {
    intercept(async (connection) => {
      for (let index = 0; index < 5; index++)
        await sql`select ${"x".repeat(400_000)} as retained`.execute(connection);
    });
    const proofs: DesiredReceiptAdmission[] = [];
    let withinBudget = true;
    for (let index = 0; index < 32 && withinBudget; index++) {
      const proof = await captureDesiredReceiptAdmission(db, transferId);
      expect(proof).not.toBeNull();
      proofs.push(proof!);
      withinBudget = withinDesiredReceiptAdmissionBudget(proofs);
    }
    expect(proofs.length).toBeGreaterThan(2);
    expect(proofs.length).toBeLessThan(32);
    expect(withinBudget).toBe(false);
    await db.transaction().execute(async (trx) => {
      const connection = await trx
        .getExecutor()
        .provideConnection(async (connection) => connection);
      const spy = vi.spyOn(connection, "executeQuery");
      try {
        expect(await verifyDesiredReceiptAdmissions(trx, proofs)).toBe(false);
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
    expect(withinDesiredReceiptAdmissionBudget([])).toBe(true);
    expect(withinDesiredReceiptAdmissionBudget([{} as DesiredReceiptAdmission])).toBe(false);
  });

  it.each(["intent", "ownership", "mapping", "journal", "association", "root"])(
    "sees own uncommitted %s changes and preserves rollback semantics",
    async (kind) => {
      const proof = await captureDesiredReceiptAdmission(db, transferId);
      expect(proof).not.toBeNull();
      await expect(
        db.transaction().execute(async (trx) => {
          if (kind === "intent")
            await trx
              .updateTable("music_import_fulfillments")
              .set({ completed_at: null })
              .where("transfer_id", "=", transferId)
              .execute();
          if (kind === "ownership")
            await trx.updateTable("ownership_claims").set({ active: 0 }).execute();
          if (kind === "mapping") await trx.deleteFrom("music_representation_files").execute();
          if (kind === "journal")
            await trx.updateTable("file_operations").set({ state: "failed" }).execute();
          if (kind === "association")
            await trx
              .updateTable("soulseek_transfers")
              .set({ correlation_id: `music-rendition-desired-job:${randomUUID()}` })
              .where("id", "=", transferId)
              .execute();
          if (kind === "root")
            await trx
              .updateTable("root_folders")
              .set({ path: path.join(temp, "changed") })
              .where("id", "=", binding.root.id)
              .execute();
          expect(await verifyDesiredReceiptAdmission(trx, proof!)).toBe(false);
          throw new Error("fixture rollback");
        })
      ).rejects.toThrow("fixture rollback");
      expect(await verifyDesiredReceiptAdmission(db, proof!)).toBe(true);
    }
  );

  it("captures RawNode data reads, including absence predicates", async () => {
    intercept(async (connection) => {
      await sql`select value from app_settings where key = ${"receipt-admission-absent"}`.execute(
        connection
      );
      await sql`select count(*) as count from music_representation_files`.execute(connection);
    });
    const proof = await captureDesiredReceiptAdmission(db, transferId);
    expect(proof).not.toBeNull();
    expect(await verifyDesiredReceiptAdmission(db, proof!)).toBe(true);
    await db.transaction().execute(async (trx) => {
      await trx
        .insertInto("app_settings")
        .values({
          key: "receipt-admission-absent",
          value: "new",
          updated_at: new Date().toISOString(),
        })
        .execute();
      expect(await verifyDesiredReceiptAdmission(trx, proof!)).toBe(false);
    });
  });

  it("refuses a new alias matching an originally exclusive physical identity", async () => {
    const proof = await captureDesiredReceiptAdmission(db, transferId);
    expect(proof).not.toBeNull();
    const asset = await db.selectFrom("file_assets").selectAll().executeTakeFirstOrThrow();
    await db
      .insertInto("file_assets")
      .values({ ...asset, id: randomUUID(), path: path.join(temp, "alias.mp3") })
      .execute();
    expect(await verifyDesiredReceiptAdmission(db, proof!)).toBe(false);
  });

  it("rejects changed bytes and missing targets without probing or writing", async () => {
    const proof = await captureDesiredReceiptAdmission(db, transferId);
    expect(proof).not.toBeNull();
    await writeFile(file, Buffer.alloc(bytes.length, 65));
    expect(await verifyDesiredReceiptAdmission(db, proof!)).toBe(false);
    await rm(file);
    expect(await verifyDesiredReceiptAdmission(db, proof!)).toBe(false);
  });

  it.each(["mutation", "raw-mutation", "volatile", "locking"])(
    "rejects unsupported %s before execution",
    async (kind) => {
      const before = await db.selectFrom("soulseek_transfers").selectAll().execute();
      intercept(async (connection) => {
        if (kind === "mutation") await connection.deleteFrom("soulseek_transfers").execute();
        if (kind === "raw-mutation")
          await sql`select 1; delete from soulseek_transfers`.execute(connection);
        if (kind === "volatile") await sql`select random()`.execute(connection);
        if (kind === "locking")
          await connection.selectFrom("soulseek_transfers").select("id").forUpdate().execute();
      });
      expect(await captureDesiredReceiptAdmission(db, transferId)).toBeNull();
      expect(await db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual(before);
    }
  );

  it("fails closed on query/result budgets and fabricated or oversized proof batches", async () => {
    expect(await verifyDesiredReceiptAdmissions(db, [])).toBe(true);
    expect(await verifyDesiredReceiptAdmission(db, {} as DesiredReceiptAdmission)).toBe(false);
    expect(await captureDesiredReceiptAdmission(db, "invalid")).toBeNull();
    const proof = await captureDesiredReceiptAdmission(db, transferId);
    expect(proof).not.toBeNull();
    expect(
      await verifyDesiredReceiptAdmissions(
        db,
        Array.from({ length: MAX_DESIRED_RECEIPT_ADMISSIONS + 1 }, () => proof!)
      )
    ).toBe(false);
    expect(await verifyDesiredReceiptAdmission(db, JSON.parse(JSON.stringify(proof)))).toBe(false);
    intercept(async (connection) => {
      await sql`select ${"x".repeat(1_048_577)} as oversized`.execute(connection);
    });
    expect(await captureDesiredReceiptAdmission(db, transferId)).toBeNull();
    vi.restoreAllMocks();
    intercept(async (connection) => {
      for (let i = 0; i < 257; i++) await sql`select ${i} as bounded`.execute(connection);
    });
    expect(await captureDesiredReceiptAdmission(db, transferId)).toBeNull();
  });

  it.each(["query", "result"])("keeps a swallowed %s refusal fail-closed", async (kind) => {
    intercept(async (connection) => {
      try {
        if (kind === "query") await connection.deleteFrom("soulseek_transfers").execute();
        else await sql`select ${"x".repeat(1_048_577)} as oversized`.execute(connection);
      } catch {
        // A recovery helper may catch a refused read. It must not erase the failed observation.
      }
    });
    expect(await captureDesiredReceiptAdmission(db, transferId)).toBeNull();
    expect(await db.selectFrom("soulseek_transfers").select("id").execute()).toEqual([
      { id: transferId },
    ]);
  });

  it("keeps the kernel isolation requirement and permits consistent caller transactions", async () => {
    await db.transaction().execute(async (trx) => {
      const proof = await captureDesiredReceiptAdmission(trx, transferId);
      if (name === "postgres") expect(proof).toBeNull();
      else expect(proof).not.toBeNull();
    });
    const tx = db.transaction();
    await (name === "postgres" ? tx.setIsolationLevel("repeatable read") : tx).execute(
      async (trx) => {
        const proof = await captureDesiredReceiptAdmission(trx, transferId);
        expect(proof).not.toBeNull();
        expect(await verifyDesiredReceiptAdmission(trx, proof!)).toBe(true);
      }
    );
  });
});
