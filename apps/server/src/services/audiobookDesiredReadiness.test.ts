import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nowIso, type Db, sql } from "@mediarr/database";
import { createPostgresTestDb, createSqliteTestDb } from "@mediarr/database/testing";
import {
  AudiobookImport,
  AudiobookRepository,
  AudiobookTransform,
  readAudiobookDesiredAssignment,
  saveAudiobookDesiredAssignment,
  type AudioProbeRunner,
  type FfmpegRunner,
} from "@mediarr/audiobooks";
import { mintTestCapability } from "@mediarr/effects/testing";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { JobEngine } from "@mediarr/jobs";
import { OwnershipGraph, statIdentity } from "@mediarr/storage";
import { reviewAudiobookDesiredReadiness } from "./audiobookDesiredReadiness.js";
import { inspectExistingAudiobook, registerExistingAudiobook } from "./existing-books.js";

const dialects = ["sqlite", "postgres"] as const;
const contexts: Array<Awaited<ReturnType<typeof createSqliteTestDb>>> = [];
const tempDirs: string[] = [];
let db: Db;
let editionId: string;

async function setup(dialect: (typeof dialects)[number]) {
  const ctx = dialect === "sqlite" ? await createSqliteTestDb() : await createPostgresTestDb();
  if (!ctx) return null;
  contexts.push(ctx);
  db = ctx.handle.db;
  const repository = new AudiobookRepository(db);
  const authorId = await repository.findOrCreateAuthor({ name: "Readiness fixture" });
  const workId = await repository.findOrCreateWork(authorId, { title: "Readiness fixture" });
  editionId = await repository.createEdition({ workIdentityId: workId });
  return ctx;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.cleanup();
  for (const dir of tempDirs.splice(0)) {
    const resolved = realpathSync(dir);
    expect(path.dirname(resolved)).toBe(realpathSync(tmpdir()));
    expect(path.basename(resolved)).toMatch(/^mediarr-audio-readiness-/);
    rmSync(resolved, { recursive: true, force: true });
  }
});

async function importAcquiredFixture(partCount = 2, generate = true) {
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-audio-readiness-"));
  tempDirs.push(dir);
  const staging = path.join(dir, "staging");
  const libraryRoot = path.join(dir, "library");
  mkdirSync(staging);
  mkdirSync(libraryRoot);
  const sources = Array.from({ length: partCount }, (_, index) => index + 1).map((track) => {
    const source = path.join(staging, `Fixture CD1 Track${track}.mp3`);
    writeFileSync(source, `synthetic acquired audio bytes ${track}`);
    return source;
  });
  const probe: AudioProbeRunner = async (file) => {
    const generated = file.endsWith(".m4b");
    const track = /Track(\d+)/i.exec(file)?.[1] ?? "1";
    return JSON.stringify({
      format: {
        format_name: generated ? "mov,mp4,m4a" : "mp3",
        duration: generated ? "240" : "120",
        bit_rate: "128000",
        tags: generated
          ? {
              title: "Readiness fixture",
              album: "Readiness fixture",
              artist: "Readiness fixture",
              album_artist: "Readiness fixture",
              composer: "Readiness narrator",
            }
          : {},
      },
      streams: [
        {
          codec_type: "audio",
          codec_name: generated ? "aac" : "mp3",
          channels: 2,
          duration: generated ? "240" : "120",
          tags: {},
        },
      ],
      chapters: generated
        ? [
            { start_time: "0", end_time: "120", tags: { title: "Part 1" } },
            { start_time: "120", end_time: "240", tags: { title: "Part 2" } },
          ]
        : [],
      ...(generated ? {} : { tags: { track, disc: "1" } }),
    });
  };
  const importer = new AudiobookImport(db, {
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    libraryRoot,
    probeRunner: probe,
    authorizeWrite: testWriteAuthorizer(),
    authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
  });
  const imported = await importer.importRepresentation(editionId, {
    sourceFiles: sources.map((source) => ({ path: source })),
  });
  if (!generate || imported.status !== "imported" || !imported.representationId) return imported;
  const ffmpeg: FfmpegRunner = async (args) => {
    if (args.includes("-version"))
      return { stdout: "ffmpeg version 7.1 fixture", stderr: "", code: 0 };
    if (args.includes("-xerror")) return { stdout: "", stderr: "", code: 0 };
    writeFileSync(args.at(-1)!, "synthetic generated M4B bytes");
    return { stdout: "", stderr: "", code: 0 };
  };
  const transform = new AudiobookTransform(db, {
    authorizeWrite: testWriteAuthorizer(),
    authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    libraryRoot,
    ffmpeg,
    probeRunner: probe,
  });
  const generated = await transform.toM4B(editionId, imported.representationId, {});
  expect(generated.status, JSON.stringify(generated)).toBe("generated");
  return imported;
}

async function registerExistingFixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-audio-readiness-"));
  tempDirs.push(dir);
  const file = path.join(dir, "Author - Whole Book.mp3");
  writeFileSync(file, "synthetic existing whole-book bytes");
  const probe: AudioProbeRunner = async () =>
    JSON.stringify({
      format: { format_name: "mp3", duration: "120", tags: {} },
      streams: [{ codec_type: "audio", codec_name: "mp3" }],
      chapters: [],
    });
  const registration = await inspectExistingAudiobook(file, probe);
  expect(registration).not.toBeNull();
  const actual = await statIdentity(file);
  const assetId = randomUUID(),
    now = nowIso();
  await db.transaction().execute(async (tx) => {
    await tx
      .insertInto("file_assets")
      .values({
        id: assetId,
        path: file,
        size_bytes: actual.sizeBytes,
        mtime: actual.mtime,
        device_id: actual.deviceId,
        inode: actual.inode,
        link_count: actual.linkCount,
        media_info: null,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
        verified_at: null,
        missing_since: null,
        discovered_at: now,
        created_at: now,
        updated_at: now,
      })
      .execute();
    editionId = await registerExistingAudiobook(tx, registration!, assetId);
    await new OwnershipGraph(tx).ingestLibraryFile(assetId, file, actual);
  });
  return { file, assetId };
}

describe("Existing audiobook registration readiness", () => {
  it("accepts current canonical registration without fabricating an import fulfillment; binds active ownership", async () => {
    await setup("sqlite");
    const { assetId } = await registerExistingFixture();
    expect(await db.selectFrom("audiobook_import_fulfillments").selectAll().execute()).toEqual([]);
    const ready = await reviewAudiobookDesiredReadiness(db, editionId);
    expect(ready).toMatchObject({ editable: true, populated: true, blockers: [] });
    await db
      .updateTable("ownership_claims")
      .set({ active: 0 })
      .where("owner_ref", "=", assetId)
      .execute();
    const missingClaim = await reviewAudiobookDesiredReadiness(db, editionId);
    expect(missingClaim.editable).toBe(false);
    expect(missingClaim.blockers).toContain("representation_unverified");
    expect(missingClaim.materialRevision).not.toBe(ready.materialRevision);
    await db
      .updateTable("ownership_claims")
      .set({ active: 1, removed_at: "x".repeat(41) })
      .where("owner_ref", "=", assetId)
      .execute();
    expect((await reviewAudiobookDesiredReadiness(db, editionId)).blockers).toContain(
      "representation_unverified"
    );
  });

  it("refuses corrupt provenance and physical identity mismatches even with the registration label", async () => {
    await setup("sqlite");
    await registerExistingFixture();
    const representation = await db
      .selectFrom("audiobook_representations")
      .selectAll()
      .where("edition_identity_id", "=", editionId)
      .executeTakeFirstOrThrow();
    const provenance = JSON.parse(representation.provenance!);
    await db
      .updateTable("audiobook_representations")
      .set({ provenance: JSON.stringify({ ...provenance, evidence: ["filename"] }) })
      .where("id", "=", representation.id)
      .execute();
    expect((await reviewAudiobookDesiredReadiness(db, editionId)).blockers).toContain(
      "representation_unverified"
    );
    await db
      .updateTable("audiobook_representations")
      .set({ provenance: representation.provenance })
      .where("id", "=", representation.id)
      .execute();
    await db.updateTable("physical_files").set({ inode: "999999999999" }).execute();
    expect((await reviewAudiobookDesiredReadiness(db, editionId)).blockers).toContain(
      "representation_unverified"
    );
  });

  it("refuses ambiguous sibling audio and actual file drift without trusting the old database snapshot", async () => {
    await setup("sqlite");
    const { file } = await registerExistingFixture();
    const ready = await reviewAudiobookDesiredReadiness(db, editionId);
    expect(ready.editable).toBe(true);
    const sibling = path.join(path.dirname(file), "02 - Chapter.mp3");
    writeFileSync(sibling, "another part");
    expect((await reviewAudiobookDesiredReadiness(db, editionId)).blockers).toContain(
      "representation_unverified"
    );
    rmSync(sibling);
    writeFileSync(file, "different and longer whole-book bytes than the registered identity");
    const drifted = await reviewAudiobookDesiredReadiness(db, editionId);
    expect(drifted.blockers).toContain("representation_unverified");
    expect(drifted.materialRevision).not.toBe(ready.materialRevision);
  });
});

describe.each(dialects)("Audiobook desired readiness (%s)", (dialect) => {
  it.skipIf(dialect === "postgres" && !process.env["TEST_POSTGRES_URL"])(
    "separates desired edits from the immutable material review without excluding asset drift",
    async () => {
      await setup(dialect);
      const imported = await importAcquiredFixture(2, false);
      const before = await reviewAudiobookDesiredReadiness(db, editionId);
      expect(before.editable).toBe(true);
      const desired = await readAudiobookDesiredAssignment(db, editionId);
      await saveAudiobookDesiredAssignment(
        db,
        editionId,
        {
          expectedRevision: desired.revision,
          assignment: {
            ...desired.assignment,
            audioTarget: { version: 1, tier: "lossy", codec: "aac" },
          },
        },
        async () => {}
      );
      const afterWish = await reviewAudiobookDesiredReadiness(db, editionId);
      expect(afterWish.editable).toBe(true);
      expect(afterWish.revision).not.toBe(before.revision);
      expect(afterWish.materialRevision).toMatch(/^[a-f0-9]{64}$/);
      expect(afterWish.materialRevision).toBe(before.materialRevision);
      await new JobEngine(db).enqueue(
        "audiobooks.m4b",
        { editionId, representationId: imported.representationId, recycleSources: false },
        { resourceRef: `audiobook-edition:${editionId}` }
      );
      const afterJob = await reviewAudiobookDesiredReadiness(db, editionId);
      expect(afterJob.editable).toBe(false);
      expect(afterJob.blockers).toContain("job_active");
      expect(afterJob.revision).not.toBe(afterWish.revision);
      expect(afterJob.materialRevision).toBe(afterWish.materialRevision);
      await db.updateTable("file_assets").set({ missing_since: nowIso() }).execute();
      const drifted = await reviewAudiobookDesiredReadiness(db, editionId);
      expect(drifted.editable).toBe(false);
      expect(drifted.materialRevision).not.toBe(before.materialRevision);
    }
  );
  it.skipIf(dialect === "postgres" && !process.env["TEST_POSTGRES_URL"])(
    "refuses active assets marked missing and binds the missing status to review",
    async () => {
      await setup(dialect);
      await importAcquiredFixture();
      const before = await reviewAudiobookDesiredReadiness(db, editionId);
      expect(before.editable).toBe(true);
      const parts = await db
        .selectFrom("audiobook_parts as p")
        .innerJoin("audiobook_representations as r", "r.id", "p.representation_id")
        .select("p.file_asset_id")
        .where("r.edition_identity_id", "=", editionId)
        .execute();
      await db
        .updateTable("file_assets")
        .set({ missing_since: nowIso() })
        .where(
          "id",
          "in",
          parts.map((part) => part.file_asset_id!)
        )
        .execute();
      const after = await reviewAudiobookDesiredReadiness(db, editionId);
      expect(after.editable).toBe(false);
      expect(after.revision).not.toBe(before.revision);
    }
  );
  it.skipIf(dialect === "postgres" && !process.env["TEST_POSTGRES_URL"])(
    "refuses acquired material whose retained asset no longer matches the import receipt",
    async () => {
      await setup(dialect);
      await importAcquiredFixture(2, false);
      const before = await reviewAudiobookDesiredReadiness(db, editionId);
      expect(before.editable).toBe(true);
      const part = await db
        .selectFrom("audiobook_parts as p")
        .innerJoin("audiobook_representations as r", "r.id", "p.representation_id")
        .select("p.file_asset_id")
        .where("r.edition_identity_id", "=", editionId)
        .orderBy("p.id")
        .executeTakeFirstOrThrow();
      await db
        .updateTable("file_assets")
        .set({ inode: "999999999999999" })
        .where("id", "=", part.file_asset_id!)
        .execute();
      const after = await reviewAudiobookDesiredReadiness(db, editionId);
      expect(after.editable).toBe(false);
      expect(after.revision).not.toBe(before.revision);
    }
  );
  it.skipIf(dialect === "postgres" && !process.env["TEST_POSTGRES_URL"])(
    "refuses a generated import whose completed header hides a failed journal operation",
    async () => {
      await setup(dialect);
      await importAcquiredFixture();
      const before = await reviewAudiobookDesiredReadiness(db, editionId);
      expect(before.editable).toBe(true);
      const generated = await db
        .selectFrom("audiobook_import_fulfillments as f")
        .innerJoin("audiobook_representations as r", "r.id", "f.representation_id")
        .select("f.plan_id")
        .where("r.source", "=", "generated")
        .where("f.edition_identity_id", "=", editionId)
        .executeTakeFirstOrThrow();
      const operation = await db
        .selectFrom("file_operations")
        .select("id")
        .where("plan_id", "=", generated.plan_id)
        .orderBy("step_index")
        .executeTakeFirstOrThrow();
      await db
        .updateTable("file_operations")
        .set({ state: "failed" })
        .where("id", "=", operation.id)
        .execute();
      const after = await reviewAudiobookDesiredReadiness(db, editionId);
      expect(after.editable).toBe(false);
      expect(after.revision).not.toBe(before.revision);
    }
  );
  it.skipIf(dialect === "postgres" && !process.env["TEST_POSTGRES_URL"])(
    "requires a consistent snapshot when borrowing a transaction",
    async () => {
      await setup(dialect);
      await importAcquiredFixture(2, false);
      const result = await db
        .transaction()
        .execute((transaction) => reviewAudiobookDesiredReadiness(transaction, editionId));
      expect(result.editable).toBe(dialect === "sqlite");
      if (dialect === "postgres") expect(result.blockers).toContain("read_snapshot_required");
    }
  );
  it.skipIf(dialect === "postgres" && !process.env["TEST_POSTGRES_URL"])(
    "refuses an original import whose completed header hides a failed journal operation",
    async () => {
      await setup(dialect);
      const imported = await importAcquiredFixture(2, false);
      expect(imported.status).toBe("imported");
      const before = await reviewAudiobookDesiredReadiness(db, editionId);
      expect(before.editable).toBe(true);
      const operation = await db
        .selectFrom("file_operations")
        .select("id")
        .where("plan_id", "=", imported.fulfillmentPlanId!)
        .orderBy("step_index")
        .executeTakeFirstOrThrow();
      await db
        .updateTable("file_operations")
        .set({ state: "failed" })
        .where("id", "=", operation.id)
        .execute();
      const after = await reviewAudiobookDesiredReadiness(db, editionId);
      expect(after.editable).toBe(false);
      expect(after.revision).not.toBe(before.revision);
    }
  );
  it.skipIf(dialect === "postgres" && !process.env["TEST_POSTGRES_URL"])(
    "allows a real acquired import after verifying its settled journal and receipts",
    async () => {
      await setup(dialect);
      const imported = await importAcquiredFixture();
      expect(imported.status).toBe("imported");
      const first = await reviewAudiobookDesiredReadiness(db, editionId);
      expect(first).toMatchObject({ editable: true, populated: true, blockers: [] });
      expect(first.revision).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.stringify(first)).not.toContain(editionId);
      expect(await reviewAudiobookDesiredReadiness(db, editionId)).toEqual(first);

      await sql`insert into jobs (id, type, payload, result, status, priority, attempt, max_attempts,
        backoff_base_ms, run_at, queued_at, cancel_requested, correlation_id, resource_ref)
        values (${randomUUID()}, 'audiobooks.import', ${JSON.stringify({ editionId })},
          ${JSON.stringify({
            status: "rejected",
            representationId: null,
            files: [],
            chapterCount: 0,
            reason: "no readable audio files passed Media Truth",
          })}, 'succeeded', 0, 0, 3,
          1000, ${nowIso()}, ${nowIso()}, 0, ${randomUUID()}, ${`audiobook-edition:${editionId}`})`.execute(
        db
      );
      const afterRejected = await reviewAudiobookDesiredReadiness(db, editionId);
      expect(afterRejected.editable).toBe(true);
      expect(afterRejected.revision).not.toBe(first.revision);

      const repository = new AudiobookRepository(db);
      const orphanId = await repository.createRepresentation({
        editionIdentityId: editionId,
        kind: "single-file",
        source: "generated",
        isDefault: false,
      });
      await repository.setRepresentationStatus(orphanId, "filled", { partCount: 1 });
      const mixed = await reviewAudiobookDesiredReadiness(db, editionId);
      expect(mixed.editable).toBe(false);
      expect(mixed.blockers).toContain("representation_unverified");

      const fulfillment = await db
        .selectFrom("audiobook_import_fulfillments")
        .select("plan_id")
        .where("edition_identity_id", "=", editionId)
        .orderBy("plan_id")
        .executeTakeFirstOrThrow();
      await db
        .updateTable("audiobook_import_fulfillments")
        .set({ payload: "{}" })
        .where("plan_id", "=", fulfillment.plan_id)
        .execute();
      const changedEvidence = await reviewAudiobookDesiredReadiness(db, editionId);
      expect(changedEvidence.revision).not.toBe(mixed.revision);
      expect(changedEvidence.editable).toBe(false);
    }
  );

  it.skipIf(dialect === "postgres" && !process.env["TEST_POSTGRES_URL"])(
    "always denies unresolved reconciliation grabs",
    async () => {
      await setup(dialect);
      await sql`insert into grabs (id, release_title, resource_ref, status, grabbed_at, correlation_id)
        values (${randomUUID()}, 'private release label', ${`audiobook-edition:${editionId}`},
          'reconciliation_required', ${nowIso()}, ${randomUUID()})`.execute(db);
      const result = await reviewAudiobookDesiredReadiness(db, editionId);
      expect(result.editable).toBe(false);
      expect(result.blockers).toContain("grab_reconciliation_required");
      expect(JSON.stringify(result)).not.toContain("private release label");
    }
  );
});

it("accepts an ordinarily populated 33-part acquired edition within its bounded part budget", async () => {
  await setup("sqlite");
  const imported = await importAcquiredFixture(33, false);
  expect(imported.status).toBe("imported");
  const readiness = await reviewAudiobookDesiredReadiness(db, editionId);
  expect(readiness).toMatchObject({ editable: true, populated: true, blockers: [] });
});
