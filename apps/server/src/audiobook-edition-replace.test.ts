import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { libraryDeletionReviewSchema } from "@mediarr/contracts";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  AudiobookImport,
  AudiobookRepository,
  audiobookAcquisitionAdmissibility,
} from "@mediarr/audiobooks";
import { mintTestCapability } from "@mediarr/effects/testing";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { BookRepository, IdentityRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { listAudiobookHuntTargets } from "./services/audiobookHuntTargets.js";
import { explainResource } from "./services/resourceExplanation.js";
import { reviewAudiobookDesiredReadiness } from "./services/audiobookDesiredReadiness.js";

/**
 * Master TODO 286 — deliberate audiobook replacement: recycling an edition's files while keeping
 * it monitored retires its representations, so the edition is acquirable again with all history kept.
 */
describe.each(await testDialects())("Audiobook edition replacement [$name]", ({ create }) => {
  let ctx: TestDbContext,
    app: Awaited<ReturnType<typeof buildApp>>,
    runtime: Runtime,
    tmp: string,
    cookie: string;

  const setMode = (mode: string) =>
    ctx.handle.db
      .insertInto("app_settings")
      .values({ key: "runtime.mode", value: mode, updated_at: nowIso() })
      .onConflict((c) => c.column("key").doUpdateSet({ value: mode, updated_at: nowIso() }))
      .execute();

  async function asset(name: string, bytes: string) {
    const dir = path.join(tmp, "library", randomUUID().slice(0, 8));
    mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, name);
    writeFileSync(filePath, bytes);
    const id = randomUUID();
    const now = nowIso();
    await ctx.handle.db
      .insertInto("file_assets")
      .values({
        id,
        path: filePath,
        size_bytes: bytes.length,
        mtime: null,
        media_info: null,
        discovered_at: now,
        verified_at: null,
        missing_since: null,
        created_at: now,
        updated_at: now,
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
      })
      .execute();
    return { id, filePath };
  }

  async function seed() {
    const db = ctx.handle.db;
    const books = new BookRepository(db);
    const author = await books.createAuthor({ name: `Author ${randomUUID().slice(0, 6)}` });
    const workId = await books.addWork(author, { title: `Work ${randomUUID().slice(0, 6)}` });
    const editionId = await new IdentityRepository(db).create("audiobook-edition");
    const now = nowIso();
    await db
      .insertInto("audiobook_editions")
      .values({
        identity_id: editionId,
        work_identity_id: workId,
        subtitle: null,
        language: null,
        abridged: null,
        publisher: null,
        publication_date: null,
        isbn: null,
        total_duration_seconds: null,
        expected_part_count: 2,
        quality_profile_id: null,
        monitored: 1,
        manual_locks: "[]",
        created_at: now,
        updated_at: now,
      })
      .execute();
    const representationId = randomUUID();
    await db
      .insertInto("audiobook_representations")
      .values({
        id: representationId,
        edition_identity_id: editionId,
        kind: "multi-file",
        container: "mp3",
        quality: "MP3-64",
        source: "acquired",
        total_duration_seconds: null,
        part_count: 2,
        is_default: 1,
        status: "filled",
        provenance: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const files = [
      await asset("01.mp3", "ID3 synthetic low bitrate part one"),
      await asset("02.mp3", "ID3 synthetic low bitrate part two"),
    ];
    for (const [index, file] of files.entries())
      await db
        .insertInto("audiobook_parts")
        .values({
          id: randomUUID(),
          representation_id: representationId,
          disc_number: null,
          part_number: index + 1,
          file_asset_id: file.id,
          title: null,
          duration_seconds: null,
          status: "present",
        })
        .execute();
    return { editionId, representationId, files, base: `audiobooks/${editionId}` };
  }

  const review = async (base: string) => {
    const response = await app.inject({
      url: `/api/v1/${base}/deletion-review`,
      headers: { cookie },
    });
    expect(response.statusCode, response.body).toBe(200);
    return libraryDeletionReviewSchema.parse(response.json());
  };
  const confirm = (base: string, current: Awaited<ReturnType<typeof review>>, mode: string) =>
    app.inject({
      method: "POST",
      url: `/api/v1/${base}/deletion`,
      headers: { cookie },
      payload: {
        version: 1,
        mode,
        expectedRevision: current.revision,
        reviewToken: current.reviewToken,
      },
    });
  const representation = (id: string) =>
    ctx.handle.db
      .selectFrom("audiobook_representations")
      .select(["status", "is_default"])
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  const hunted = async (editionId: string) =>
    (await listAudiobookHuntTargets(ctx.handle.db, null, 200)).targets.some(
      (target) => target.resourceRef === `audiobook-edition:${editionId}`
    );

  beforeEach(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-audiobook-replace-"));
    ctx = await create();
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: tmp,
      MEDIARR_LOG_LEVEL: "error",
    });
    runtime = createRuntime(ctx.handle.db, { pollMs: 25, dataDir: tmp });
    app = await buildApp({
      config,
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(tmp, "no-dist"),
    });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "audiobook-replace-fixture-password" },
    });
    cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    await runtime.mode.setObserve(false);
    await setMode("normal");
  });
  afterEach(async () => {
    await app?.close();
    await runtime?.stop();
    await ctx?.cleanup();
    if (tmp && path.basename(tmp).startsWith("mediarr-audiobook-replace-"))
      rmSync(tmp, { recursive: true, force: true });
  });

  it("retires the representation and reopens the edition for acquisition, keeping its history", async () => {
    const { editionId, representationId, files, base } = await seed();
    expect((await audiobookAcquisitionAdmissibility(ctx.handle.db, editionId)).kind).toBe(
      "blocked"
    );
    expect(await hunted(editionId)).toBe(false);

    const response = await confirm(base, await review(base), "files_keep_monitoring");
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ status: "removed", filesRecycled: 2, monitored: true });
    expect(files.some((file) => existsSync(file.filePath))).toBe(false);
    // history is kept: the representation and its parts remain, retired and unlinked
    expect(await representation(representationId)).toEqual({ status: "retired", is_default: 0 });
    const parts = await ctx.handle.db
      .selectFrom("audiobook_parts")
      .select(["file_asset_id", "status"])
      .where("representation_id", "=", representationId)
      .execute();
    expect(parts).toEqual([
      { file_asset_id: null, status: "missing" },
      { file_asset_id: null, status: "missing" },
    ]);
    expect(await ctx.handle.db.selectFrom("deletion_tombstones").select("id").execute()).toEqual(
      []
    );
    // the bytes are in the recycle bin
    const walk = (folder: string): string[] =>
      existsSync(folder)
        ? readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
            entry.isDirectory()
              ? walk(path.join(folder, entry.name))
              : [path.join(folder, entry.name)]
          )
        : [];
    // S2: recycled bytes live in the library root's .mediarr-recycle (legacy: <data>/recycle)
    const recycled = walk(tmp)
      .filter((file) => /[\\/](\.mediarr-)?recycle[\\/]/.test(file))
      .map((file) => readFileSync(file, "utf8"));
    expect(recycled).toContain("ID3 synthetic low bitrate part one");

    expect(await audiobookAcquisitionAdmissibility(ctx.handle.db, editionId)).toEqual({
      kind: "replacement",
      retiredRepresentationIds: [representationId],
    });
    expect(await hunted(editionId)).toBe(true);
    const explanation = await explainResource(
      ctx.handle.db,
      runtime,
      `audiobook-edition:${editionId}`
    );
    expect(JSON.stringify(explanation)).not.toMatch(/has_files|job_history|import_in_flight/);
  });

  it("keeps the representation when monitoring stops, and in Safe Mode", async () => {
    const stopped = await seed();
    const unmonitor = await confirm(stopped.base, await review(stopped.base), "files_unmonitor");
    expect(unmonitor.json()).toMatchObject({ status: "removed", monitored: false });
    expect((await representation(stopped.representationId)).status).toBe("filled");
    expect(await hunted(stopped.editionId)).toBe(false);

    await setMode("safe");
    const safe = await seed();
    const planned = await confirm(safe.base, await review(safe.base), "files_keep_monitoring");
    expect(planned.statusCode, planned.body).toBe(200);
    expect(planned.json()).toMatchObject({ status: "plan_only", filesRecycled: 0 });
    expect(safe.files.every((file) => existsSync(file.filePath))).toBe(true);
    expect(await representation(safe.representationId)).toEqual({
      status: "filled",
      is_default: 1,
    });
  });

  it("refuses when a reviewed file is gone from disk, and stays closed in Observe", async () => {
    const { representationId, files, base } = await seed();
    const current = await review(base);
    rmSync(files[1]!.filePath);
    const refused = await confirm(base, current, "files_keep_monitoring");
    expect(refused.json()).toMatchObject({ status: "reconciliation_required", filesRecycled: 0 });
    expect(existsSync(files[0]!.filePath)).toBe(true);
    expect((await representation(representationId)).status).toBe("filled");

    writeFileSync(files[1]!.filePath, "ID3 synthetic low bitrate part two");
    await runtime.mode.setObserve(true);
    const observed = await confirm(base, await review(base), "files_keep_monitoring");
    expect(observed.statusCode).toBe(503);
    expect(files.every((file) => existsSync(file.filePath))).toBe(true);
    expect((await representation(representationId)).status).toBe("filled");
  });

  it("does not reopen an edition whose retired representation still owns a file", async () => {
    const { editionId, representationId, base } = await seed();
    await confirm(base, await review(base), "files_keep_monitoring");
    expect((await representation(representationId)).status).toBe("retired");
    // a stale part link (for example from a repair in between) blocks instead of guessing
    const stray = await asset("03.mp3", "ID3 stray");
    await ctx.handle.db
      .insertInto("audiobook_parts")
      .values({
        id: randomUUID(),
        representation_id: representationId,
        disc_number: null,
        part_number: 3,
        file_asset_id: stray.id,
        title: null,
        duration_seconds: null,
        status: "present",
      })
      .execute();
    expect(await audiobookAcquisitionAdmissibility(ctx.handle.db, editionId)).toEqual({
      kind: "blocked",
      code: "retired_files_linked",
    });
    expect(await hunted(editionId)).toBe(false);
  });

  it("recycles an imported edition with its sidecars and accepts the replacement import", async () => {
    const db = ctx.handle.db;
    const repo = new AudiobookRepository(db);
    const author = await repo.findOrCreateAuthor({ name: "Replacement Import Author" });
    const work = await repo.findOrCreateWork(author, { title: "Replacement Import Work" });
    const editionId = await repo.createEdition({ workIdentityId: work });
    const root = path.join(tmp, "audiobooks");
    mkdirSync(root);
    const importer = new AudiobookImport(db, {
      libraryRoot: root,
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
      probeRunner: async () =>
        JSON.stringify({
          format: { format_name: "mp3", duration: "60", tags: {} },
          streams: [{ codec_type: "audio", codec_name: "mp3", channels: 2, duration: "60" }],
          chapters: [],
        }),
    });
    const importFrom = async (folder: string, bytes: string) => {
      mkdirSync(path.join(tmp, folder));
      const source = path.join(tmp, folder, "book.mp3");
      writeFileSync(source, bytes);
      return importer.importRepresentation(editionId, { sourceFiles: [{ path: source }] });
    };
    const first = await importFrom("download-a", "ID3 synthetic low bitrate audiobook");
    expect(first.status, JSON.stringify(first)).toBe("imported");
    const folder = path.dirname(first.files[0]!);
    expect(existsSync(path.join(folder, "metadata.opf"))).toBe(true);

    const base = `audiobooks/${editionId}`;
    const current = await review(base);
    // the journaled sidecar is one of the edition's files
    expect(current.files.count).toBe(2);
    const response = await confirm(base, current, "files_keep_monitoring");
    expect(response.json()).toMatchObject({ status: "removed", filesRecycled: 2 });
    expect(existsSync(first.files[0]!)).toBe(false);
    expect(existsSync(path.join(folder, "metadata.opf"))).toBe(false);
    expect((await audiobookAcquisitionAdmissibility(db, editionId)).kind).toBe("replacement");

    const second = await importFrom("download-b", "ID3 synthetic better audiobook");
    expect(second.status, JSON.stringify(second)).toBe("imported");
    expect(readFileSync(first.files[0]!, "utf8")).toBe("ID3 synthetic better audiobook");
    expect((await audiobookAcquisitionAdmissibility(db, editionId)).kind).toBe("blocked");
    const statuses = await db
      .selectFrom("audiobook_representations")
      .select("status")
      .where("edition_identity_id", "=", editionId)
      .execute();
    expect(statuses.map((row) => row.status).sort()).toEqual(["filled", "retired"]);
    // the retired copy is settled history: the current copy can be reconfigured again
    const readiness = await reviewAudiobookDesiredReadiness(db, editionId);
    expect(readiness.blockers).toEqual([]);
    expect(readiness.editable).toBe(true);
  });

  it("reopens an edition whose part a scan had already found missing", async () => {
    const { editionId, representationId, files, base } = await seed();
    rmSync(files[1]!.filePath);
    await ctx.handle.db
      .updateTable("file_assets")
      .set({ missing_since: nowIso() })
      .where("id", "=", files[1]!.id)
      .execute();
    const response = await confirm(base, await review(base), "files_keep_monitoring");
    expect(response.json()).toMatchObject({ status: "removed", filesRecycled: 1 });
    expect((await representation(representationId)).status).toBe("retired");
    expect(
      await ctx.handle.db
        .selectFrom("audiobook_parts")
        .select("file_asset_id")
        .where("representation_id", "=", representationId)
        .where("file_asset_id", "is not", null)
        .execute()
    ).toEqual([]);
    expect((await audiobookAcquisitionAdmissibility(ctx.handle.db, editionId)).kind).toBe(
      "replacement"
    );
  });
});
