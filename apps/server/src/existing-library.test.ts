import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  symlinkSync,
  renameSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sql } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository, FileAssetRepository } from "@mediarr/domain";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { DeletionExecutor, OwnershipGraph, RecycleBin, statIdentity } from "@mediarr/storage";
import { testRecycler } from "@mediarr/storage/testing";
import type { RegisteredRoot } from "@mediarr/workbench";
import { scanExistingLibrary } from "./services/existing-library.js";

let dir: string;
let ctx: TestDbContext;
let root: RegisteredRoot;
beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "mediarr-existing-library-"));
  const library = path.join(dir, "library");
  mkdirSync(library);
  root = { id: "library:book", kind: "library", domain: "book", path: library, writable: false };
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
  rmSync(dir, { recursive: true, force: true });
});
function epub(name = "unhelpful-filename.epub", title = "Fixture Novel", isbn?: string) {
  const archive = new AdmZip();
  archive.addFile("mimetype", Buffer.from("application/epub+zip"));
  archive.addFile(
    "META-INF/container.xml",
    Buffer.from(
      '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>'
    )
  );
  archive.addFile(
    "OEBPS/content.opf",
    Buffer.from(
      `<package xmlns="http://www.idpf.org/2007/opf"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${title}</dc:title><dc:creator>Fixture Author</dc:creator><dc:language>en</dc:language>${isbn ? `<dc:identifier>urn:isbn:${isbn}</dc:identifier>` : ""}</metadata></package>`
    )
  );
  const file = path.join(root.path, name);
  archive.writeZip(file);
  return file;
}
async function counts() {
  return Promise.all(
    ["file_assets", "works", "authors", "book_editions", "edition_format_assets"].map(
      async (table) => {
        const row = await sql<{ n: number }>`select count(*) as n from ${sql.table(table)}`.execute(
          ctx.handle.db
        );
        return row.rows[0]!.n;
      }
    )
  );
}

it.each(["book", "audiobook"] as const)(
  "leaves no partial library registration when a %s edition already owns the ISBN",
  async (kind) => {
    const db = ctx.handle.db;
    const books = new BookRepository(db);
    const author = await books.createAuthor({ name: "Existing author" });
    const work = await books.addWork(author, { title: "Existing work" });
    if (kind === "book") await books.addEdition(work, { kind: "ebook", isbn: "9780306406157" });
    else
      await new AudiobookRepository(db).createEdition({
        workIdentityId: work,
        isbn: "9780306406157",
      });
    const file = epub("candidate.epub", "Unrelated incoming work", "0-306-40615-2");
    const bytes = readFileSync(file);
    const tables = [
      "media_identities",
      "authors",
      "works",
      "book_editions",
      "audiobook_editions",
      "file_assets",
      "edition_format_assets",
      "physical_files",
      "ownership_claims",
      "external_aliases",
    ] as const;
    const snapshot = () =>
      Promise.all(tables.map((table) => db.selectFrom(table).selectAll().execute()));
    const before = await snapshot();
    expect(await scanExistingLibrary(db, root, { mode: "apply" })).toMatchObject({
      registered: 0,
      review: 1,
    });
    expect(await snapshot()).toEqual(before);
    expect(readFileSync(file)).toEqual(bytes);
  }
);

it("acquires ISBN admission before any Book registration FileAsset write or binding", async () => {
  epub();
  const writes: string[] = [];
  const db = ctx.handle.db.withPlugin({
    transformQuery(args) {
      const node = args.node as unknown as {
        kind: string;
        into?: { table?: { identifier?: { name?: string } } };
        table?: { table?: { identifier?: { name?: string } } };
      };
      const table = (
        node.kind === "InsertQueryNode"
          ? node.into
          : node.kind === "UpdateQueryNode"
            ? node.table
            : undefined
      )?.table?.identifier?.name;
      if (table === "file_assets" || table === "book_isbn_write_guard") writes.push(table);
      return args.node;
    },
    async transformResult(args) {
      return args.result;
    },
  });
  expect(await scanExistingLibrary(db, root, { mode: "apply" })).toMatchObject({
    registered: 1,
    review: 0,
  });
  const isbn = writes.indexOf("book_isbn_write_guard");
  const file = writes.indexOf("file_assets");
  expect(isbn, JSON.stringify(writes)).toBeGreaterThanOrEqual(0);
  expect(file, JSON.stringify(writes)).toBeGreaterThanOrEqual(0);
  expect(isbn, JSON.stringify(writes)).toBeLessThan(file);
});
function musicFixture() {
  root = { ...root, id: "library:music", domain: "music" };
  const file = path.join(root.path, "01.flac");
  writeFileSync(file, "synthetic audio bytes");
  const probe = vi.fn(async () =>
    JSON.stringify({
      streams: [{ codec_type: "audio", codec_name: "flac" }],
      format: {
        format_name: "flac",
        duration: "150",
        tags: {
          artist: "Fixture Artist",
          album: "Fixture Album",
          title: "Fixture Track",
          track: "1",
          disc: "1",
        },
      },
    })
  );
  return { file, probe };
}
async function musicCounts() {
  return Promise.all(
    [
      "file_assets",
      "artists",
      "album_groups",
      "album_editions",
      "tracks",
      "track_file_mappings",
    ].map(async (table) => {
      const result = await sql<{
        n: number;
      }>`select count(*) as n from ${sql.table(table)}`.execute(ctx.handle.db);
      return result.rows[0]!.n;
    })
  );
}
async function ownershipCounts() {
  return Promise.all(
    ["physical_files", "ownership_claims"].map(async (table) => {
      const result = await sql<{
        n: number;
      }>`select count(*) as n from ${sql.table(table)}`.execute(ctx.handle.db);
      return result.rows[0]!.n;
    })
  );
}
async function attachKnownPodcastOrCreatorFile(file: string, domain: "podcast" | "creator") {
  const now = new Date().toISOString();
  const identity = await statIdentity(file);
  const assetId = `${domain}-known-asset`;
  await ctx.handle.db
    .insertInto("file_assets")
    .values({
      id: assetId,
      path: file,
      size_bytes: identity.sizeBytes,
      mtime: identity.mtime,
      device_id: identity.deviceId,
      inode: identity.inode,
      link_count: identity.linkCount,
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
  if (domain === "podcast") {
    await ctx.handle.db
      .insertInto("media_identities")
      .values([
        { id: "podcast-show", kind: "podcast-show", created_at: now, updated_at: now },
        { id: "podcast-episode", kind: "podcast-episode", created_at: now, updated_at: now },
      ])
      .execute();
    await ctx.handle.db
      .insertInto("podcast_shows")
      .values({
        identity_id: "podcast-show",
        title: "Fixture Podcast",
        feed_url: "https://example.test/feed.xml",
        author: null,
        description: null,
        image_url: null,
        language: null,
        monitored: 1,
        root_folder: null,
        retention_keep_recent: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    await ctx.handle.db
      .insertInto("podcast_episodes")
      .values({
        identity_id: "podcast-episode",
        show_identity_id: "podcast-show",
        guid: "fixture-episode",
        title: "Fixture Episode",
        enclosure_url: null,
        enclosure_type: null,
        published_at: null,
        duration_seconds: null,
        season: null,
        episode: null,
        description: null,
        monitored: 1,
        wanted: 0,
        file_asset_id: assetId,
        created_at: now,
        updated_at: now,
      })
      .execute();
  } else {
    await ctx.handle.db
      .insertInto("media_identities")
      .values({ id: "creator-media", kind: "creator-media", created_at: now, updated_at: now })
      .execute();
    await ctx.handle.db
      .insertInto("creator_media")
      .values({
        identity_id: "creator-media",
        creator_identity_id: null,
        provider: "youtube",
        provider_media_id: "fixture-media",
        title: "Fixture Creator Media",
        url: "https://example.test/watch?v=fixture",
        content_kind: "video",
        live_status: null,
        published_at: null,
        duration_seconds: null,
        description: null,
        language: null,
        monitored: 1,
        wanted: 0,
        file_asset_id: assetId,
        created_at: now,
        updated_at: now,
      })
      .execute();
  }
  return assetId;
}
it("reuses unchanged music attachments on apply without probing, while preview still inspects", async () => {
  const { file, probe } = musicFixture();
  const before = readFileSync(file);
  expect(await scanExistingLibrary(ctx.handle.db, root, { mode: "apply", probe })).toMatchObject({
    registered: 1,
    review: 0,
  });
  expect(probe).toHaveBeenCalledTimes(1);
  const initial = await musicCounts();
  expect(initial).toEqual([1, 1, 1, 1, 1, 1]);
  // A successful registration must immediately be safe for ownership-aware deletion and repair.
  // Waiting for the later Integrity sweep would leave a completed UI flow without its data-plane
  // ownership proof.
  expect(await ownershipCounts()).toEqual([1, 1]);
  await ctx.handle.db.deleteFrom("ownership_claims").execute();
  expect(await ownershipCounts()).toEqual([1, 0]);
  await ctx.handle.db
    .updateTable("file_assets")
    .set({ missing_since: "2026-01-01T00:00:00.000Z" })
    .execute();
  expect(await scanExistingLibrary(ctx.handle.db, root, { mode: "apply", probe })).toMatchObject({
    examined: 1,
    matched: 1,
    registered: 0,
    review: 0,
  });
  expect(probe).toHaveBeenCalledTimes(1);
  expect(await musicCounts()).toEqual(initial);
  expect(await ownershipCounts()).toEqual([1, 1]);
  expect(
    await ctx.handle.db
      .selectFrom("file_assets")
      .select(["missing_since", "verified_at"])
      .executeTakeFirstOrThrow()
  ).toEqual({ missing_since: null, verified_at: null });
  expect(await scanExistingLibrary(ctx.handle.db, root, { mode: "preview", probe })).toMatchObject({
    matched: 1,
    registered: 0,
  });
  expect(probe).toHaveBeenCalledTimes(2);
  expect(readFileSync(file)).toEqual(before);
});
it.each(["inode", "size", "mtime"] as const)(
  "does not reuse a music attachment when its %s changed",
  async (changed) => {
    const { file, probe } = musicFixture();
    const fixed = new Date("2026-01-01T00:00:00.000Z");
    utimesSync(file, fixed, fixed);
    const original = statSync(file, { bigint: true });
    await scanExistingLibrary(ctx.handle.db, root, { mode: "apply", probe });
    const initial = await musicCounts();
    if (changed === "inode") {
      const bytes = readFileSync(file);
      renameSync(file, path.join(dir, "retained-original.flac"));
      writeFileSync(file, bytes);
      utimesSync(file, fixed, fixed);
      expect(statSync(file, { bigint: true }).ino).not.toBe(original.ino);
      expect(statSync(file, { bigint: true }).mtimeMs).toBe(original.mtimeMs);
      expect(statSync(file, { bigint: true }).size).toBe(original.size);
    } else if (changed === "size") {
      writeFileSync(file, "new audio with different size");
      utimesSync(file, fixed, fixed);
    } else utimesSync(file, fixed, new Date("2026-01-02T00:00:00.000Z"));
    const report = await scanExistingLibrary(ctx.handle.db, root, { mode: "apply", probe });
    expect(report).toMatchObject({ registered: 0, review: 1 });
    expect(report.examples[0]?.reason).toContain("Registered file changed");
    expect(probe).toHaveBeenCalledTimes(2);
    expect(await musicCounts()).toEqual(initial);
  }
);
it("inspects and restores a music attachment when only the unchanged asset row exists", async () => {
  const { probe } = musicFixture();
  await scanExistingLibrary(ctx.handle.db, root, { mode: "apply", probe });
  await ctx.handle.db.deleteFrom("track_file_mappings").execute();
  await ctx.handle.db
    .updateTable("file_assets")
    .set({ missing_since: "2026-01-01T00:00:00.000Z" })
    .execute();
  expect(await musicCounts()).toEqual([1, 1, 1, 1, 1, 0]);
  expect(await scanExistingLibrary(ctx.handle.db, root, { mode: "apply", probe })).toMatchObject({
    registered: 1,
    review: 0,
  });
  expect(probe).toHaveBeenCalledTimes(2);
  expect(await musicCounts()).toEqual([1, 1, 1, 1, 1, 1]);
  expect(
    await ctx.handle.db
      .selectFrom("file_assets")
      .select(["missing_since", "verified_at"])
      .executeTakeFirstOrThrow()
  ).toEqual({ missing_since: null, verified_at: null });
});
it("previews real EPUB metadata without writes, then applies idempotently without changing source", async () => {
  const file = epub();
  const bytes = readFileSync(file);
  const before = statSync(file);
  expect(await scanExistingLibrary(ctx.handle.db, root, { mode: "preview" })).toMatchObject({
    examined: 1,
    matched: 1,
    registered: 0,
    review: 0,
  });
  expect(await counts()).toEqual([0, 0, 0, 0, 0]);
  expect(await scanExistingLibrary(ctx.handle.db, root, { mode: "apply" })).toMatchObject({
    matched: 1,
    registered: 1,
    review: 0,
  });
  const applied = await counts();
  expect(applied).toEqual([1, 1, 1, 1, 1]);
  expect(await ownershipCounts()).toEqual([1, 1]);
  await scanExistingLibrary(ctx.handle.db, root, { mode: "apply" });
  expect(await counts()).toEqual(applied);
  expect(
    await ctx.handle.db.selectFrom("works").select(["title", "monitored"]).executeTakeFirstOrThrow()
  ).toMatchObject({ title: "Fixture Novel", monitored: 0 });
  expect(readFileSync(file)).toEqual(bytes);
  expect(statSync(file).mtimeMs).toBe(before.mtimeMs);
});

it.each(["present", "physically reappeared", "attached and physically reappeared"] as const)(
  "registers the %s EPUB using its existing canonical asset",
  async (state) => {
    const file = epub();
    const bytes = readFileSync(file);
    const identity = await statIdentity(file);
    const files = new FileAssetRepository(ctx.handle.db);
    const asset = await files.upsertByPath({ path: file, ...identity });
    if (state === "attached and physically reappeared") {
      expect(await scanExistingLibrary(ctx.handle.db, root, { mode: "apply" })).toMatchObject({
        registered: 1,
        review: 0,
      });
    }
    const before = await counts();
    if (state !== "present") {
      const retained = path.join(dir, "temporarily-absent.epub");
      renameSync(file, retained);
      await files.markMissing(asset.id);
      expect(existsSync(file)).toBe(false);
      expect((await files.get(asset.id))!.missing_since).not.toBeNull();
      renameSync(retained, file);
      expect(await statIdentity(file)).toEqual(identity);
    }
    expect(await counts()).toEqual(before);
    const report = await scanExistingLibrary(ctx.handle.db, root, { mode: "apply" });
    expect(report).toMatchObject({
      examined: 1,
      matched: 1,
      registered: state === "attached and physically reappeared" ? 0 : 1,
      ownershipReconciled: 1,
      review: 0,
    });
    expect(await counts()).toEqual([1, 1, 1, 1, 1]);
    expect(await ownershipCounts()).toEqual([1, 1]);
    expect(await files.get(asset.id)).toMatchObject({ path: file, missing_since: null });
    expect(await ctx.handle.db.selectFrom("edition_format_assets").selectAll().execute()).toEqual([
      expect.objectContaining({ file_asset_id: asset.id, format: "epub" }),
    ]);
    expect(await ctx.handle.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
    expect(readFileSync(file)).toEqual(bytes);
    expect(await statIdentity(file)).toEqual(identity);
  }
);

it.each(["inventory", "attached", "inventory-missing", "attached-missing"] as const)(
  "reviews a %s EPUB during an admitted recycle without registering dangling links",
  async (state) => {
    const file = epub();
    const bytes = readFileSync(file);
    const identity = await statIdentity(file);
    const files = new FileAssetRepository(ctx.handle.db);
    const asset = await files.upsertByPath({ path: file, ...identity });
    if (state.startsWith("attached")) {
      expect(await scanExistingLibrary(ctx.handle.db, root, { mode: "apply" })).toMatchObject({
        registered: 1,
        review: 0,
      });
    }
    const bin = new RecycleBin(ctx.handle.db, path.join(dir, "recycle"));
    const deletion = new DeletionExecutor(
      ctx.handle.db,
      new OwnershipGraph(ctx.handle.db),
      testRecycler(bin)
    );
    const plan = await deletion.createPlan({
      resourceRef: `file:${asset.id}`,
      files: [{ id: asset.id, path: file }],
      correlationId: "existing-library-binding-contract",
    });
    expect(plan.files).toHaveLength(1);
    expect(plan.files[0]!.action).toBe("recycle");
    let signalRecycle!: () => void;
    const recycleStarted = new Promise<void>((resolve) => {
      signalRecycle = resolve;
    });
    let releaseRecycle!: () => void;
    const recycleReleased = new Promise<void>((resolve) => {
      releaseRecycle = resolve;
    });
    const realRecycle = bin.recycleFile.bind(bin);
    // Pause after real destructive journal admission, before the raw bin performs its real move.
    const recycleBoundary = vi.spyOn(bin, "recycleFile").mockImplementation(async (...args) => {
      signalRecycle();
      await recycleReleased;
      return realRecycle(...args);
    });
    const domainTables = [
      "media_identities",
      "authors",
      "works",
      "book_editions",
      "edition_format_assets",
      "audiobook_parts",
      "track_file_mappings",
      "comic_issues",
      "podcast_episodes",
      "creator_media",
    ] as const;
    const domainState = () =>
      Promise.all(
        domainTables.map((table) => ctx.handle.db.selectFrom(table).selectAll().execute())
      );
    const domainsBefore = await domainState();
    if (state.startsWith("inventory"))
      expect(domainsBefore.every((rows) => rows.length === 0)).toBe(true);
    const deletionRun = deletion.execute(plan.id, "synthetic existing-library registration race");
    try {
      await Promise.race([
        recycleStarted,
        deletionRun.then(() => {
          throw new Error("Deletion ended before the recycle barrier");
        }),
      ]);
      const operation = await ctx.handle.db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", plan.id)
        .where("kind", "=", "recycle")
        .executeTakeFirstOrThrow();
      expect(operation).toMatchObject({ state: "in_progress", source_path: file });
      expect(readFileSync(file)).toEqual(bytes);
      if (state.endsWith("missing")) await files.markMissing(asset.id);
      const assetBefore = await files.get(asset.id);
      if (state.endsWith("missing")) expect(assetBefore!.missing_since).not.toBeNull();
      else expect(assetBefore!.missing_since).toBeNull();
      const physicalBefore = await ctx.handle.db.selectFrom("physical_files").selectAll().execute();
      const ownershipBefore = await ctx.handle.db
        .selectFrom("ownership_claims")
        .selectAll()
        .execute();
      expect(await ownershipCounts()).toEqual([1, 1]);

      const report = await scanExistingLibrary(ctx.handle.db, root, { mode: "apply" });
      expect.soft(report).toMatchObject({
        examined: 1,
        registered: 0,
        ownershipReconciled: 0,
        review: 1,
      });
      expect.soft(await domainState()).toEqual(domainsBefore);
      expect.soft(await files.get(asset.id)).toEqual(assetBefore);
      expect
        .soft(await ctx.handle.db.selectFrom("physical_files").selectAll().execute())
        .toEqual(physicalBefore);
      expect
        .soft(await ctx.handle.db.selectFrom("ownership_claims").selectAll().execute())
        .toEqual(ownershipBefore);
      expect(readFileSync(file)).toEqual(bytes);
      expect(
        await ctx.handle.db
          .selectFrom("file_operations")
          .selectAll()
          .where("id", "=", operation.id)
          .executeTakeFirstOrThrow()
      ).toEqual(operation);
    } finally {
      releaseRecycle();
      try {
        expect(await deletionRun).toMatchObject({ status: "completed", recycledFiles: [file] });
      } finally {
        recycleBoundary.mockRestore();
      }
    }
    expect(existsSync(file)).toBe(false);
    expect((await files.get(asset.id))!.missing_since).not.toBeNull();
    const recycled = await ctx.handle.db
      .selectFrom("recycle_items")
      .selectAll()
      .where("original_path", "=", file)
      .executeTakeFirstOrThrow();
    expect(readFileSync(recycled.recycle_path)).toEqual(bytes);
    expect(
      await domainState(),
      "a completed recycle must not leave newly registered domain links"
    ).toEqual(domainsBefore);
  }
);

it("links registered audiobooks and comics into the ownership graph immediately", async () => {
  root = { ...root, id: "library:audiobook", domain: "audiobook" };
  const audiobook = path.join(root.path, "Audio Book.mp3");
  writeFileSync(audiobook, "synthetic audiobook bytes");
  writeFileSync(
    path.join(root.path, "metadata.json"),
    JSON.stringify({ title: "Audio Book", authors: ["Fixture Author"], narrators: ["Reader"] })
  );
  const probe = vi.fn(async () =>
    JSON.stringify({
      streams: [{ codec_type: "audio", codec_name: "mp3" }],
      format: { format_name: "mp3", duration: "120", tags: {} },
    })
  );
  expect(await scanExistingLibrary(ctx.handle.db, root, { mode: "apply", probe })).toMatchObject({
    registered: 1,
    ownershipReconciled: 1,
    review: 0,
  });
  expect(await ownershipCounts()).toEqual([1, 1]);

  root = { ...root, id: "library:comic", domain: "comic" };
  const comic = new AdmZip();
  comic.addFile("001.jpg", Buffer.from("page"));
  comic.writeZip(path.join(root.path, "Saga 001.cbz"));
  expect(await scanExistingLibrary(ctx.handle.db, root, { mode: "apply" })).toMatchObject({
    registered: 1,
    ownershipReconciled: 1,
    review: 0,
  });
  expect(await ownershipCounts()).toEqual([2, 2]);
});
it("reconciles ownership for explicitly attached podcast and creator files without adopting unknown files", async () => {
  const podcastRoot = path.join(dir, "podcasts");
  mkdirSync(podcastRoot);
  const podcastFile = path.join(podcastRoot, "known.mp3");
  writeFileSync(podcastFile, "known podcast bytes");
  const podcastAssetId = await attachKnownPodcastOrCreatorFile(podcastFile, "podcast");
  writeFileSync(path.join(podcastRoot, "unlinked.mp3"), "unknown podcast bytes");
  root = {
    id: "library:podcast",
    kind: "library",
    domain: "podcast",
    path: podcastRoot,
    writable: false,
  };
  const podcastReport = await scanExistingLibrary(ctx.handle.db, root, { mode: "apply" });
  expect(podcastReport).toMatchObject({
    matched: 1,
    registered: 0,
    ownershipReconciled: 1,
    review: 1,
  });
  expect(podcastReport.examples).toEqual([
    expect.objectContaining({
      path: "unlinked.mp3",
      reason: "Needs an explicit feed or channel identity before registration",
    }),
  ]);
  expect(
    await ctx.handle.db
      .selectFrom("ownership_claims")
      .select(["owner_ref", "path", "active"])
      .where("owner_kind", "=", "library")
      .execute()
  ).toEqual([{ owner_ref: podcastAssetId, path: podcastFile, active: 1 }]);
  expect(await ctx.handle.db.selectFrom("file_assets").select("id").execute()).toHaveLength(1);
  await ctx.handle.db.deleteFrom("ownership_claims").execute();
  expect(await scanExistingLibrary(ctx.handle.db, root, { mode: "apply" })).toMatchObject({
    matched: 1,
    registered: 0,
    ownershipReconciled: 1,
    review: 1,
  });

  const creatorRoot = path.join(dir, "creators");
  mkdirSync(creatorRoot);
  const creatorFile = path.join(creatorRoot, "known.mp4");
  writeFileSync(creatorFile, "known creator bytes");
  const creatorAssetId = await attachKnownPodcastOrCreatorFile(creatorFile, "creator");
  writeFileSync(path.join(creatorRoot, "unlinked.mp4"), "unknown creator bytes");
  root = {
    id: "library:creator",
    kind: "library",
    domain: "creator",
    path: creatorRoot,
    writable: false,
  };
  const creatorReport = await scanExistingLibrary(ctx.handle.db, root, { mode: "apply" });
  expect(creatorReport).toMatchObject({
    matched: 1,
    registered: 0,
    ownershipReconciled: 1,
    review: 1,
  });
  expect(creatorReport.examples).toEqual([
    expect.objectContaining({
      path: "unlinked.mp4",
      reason: "Needs an explicit feed or channel identity before registration",
    }),
  ]);
  expect(
    await ctx.handle.db
      .selectFrom("ownership_claims")
      .select(["owner_ref", "path", "active"])
      .where("owner_kind", "=", "library")
      .orderBy("path")
      .execute()
  ).toEqual([
    { owner_ref: creatorAssetId, path: creatorFile, active: 1 },
    { owner_ref: podcastAssetId, path: podcastFile, active: 1 },
  ]);
});
it("applies eight EPUBs concurrently without transaction failures or duplicate identities on repeat", async () => {
  const titles = Array.from({ length: 8 }, (_, index) => `Concurrent Novel ${index}`);
  const files = titles.map((title, index) => epub(`volume-${index}.epub`, title));
  const bytes = files.map((file) => readFileSync(file));
  for (let pass = 0; pass < 2; pass++) {
    const report = await scanExistingLibrary(ctx.handle.db, root, { mode: "apply" });
    expect(report).toMatchObject({
      examined: 8,
      matched: 8,
      registered: pass === 0 ? 8 : 0,
      ownershipReconciled: 8,
      review: 0,
      complete: true,
    });
    expect(report.examples).toEqual([]);
    expect(await counts()).toEqual([8, 8, 1, 8, 8]);
    expect(
      (await ctx.handle.db.selectFrom("works").select("title").orderBy("title").execute()).map(
        (work) => work.title
      )
    ).toEqual(titles);
  }
  expect(files.map((file) => readFileSync(file))).toEqual(bytes);
});

it("rolls back the asset and new identities when domain attachment fails", async () => {
  epub();
  await sql`create trigger fixture_attachment_failure before insert on edition_format_assets begin select raise(abort, 'fixture attachment failure'); end`.execute(
    ctx.handle.db
  );
  expect(await scanExistingLibrary(ctx.handle.db, root, { mode: "apply" })).toMatchObject({
    registered: 0,
    review: 1,
  });
  expect(await counts()).toEqual([0, 0, 0, 0, 0]);
});
it("requires review when an existing path is replaced with the same size and mtime", async () => {
  const file = epub();
  const fixedTime = new Date("2026-01-01T00:00:00.000Z");
  utimesSync(file, fixedTime, fixedTime);
  const before = statSync(file, { bigint: true });
  const bytes = readFileSync(file);
  await scanExistingLibrary(ctx.handle.db, root, { mode: "apply" });
  renameSync(file, path.join(dir, "retained-original.epub"));
  writeFileSync(file, bytes);
  utimesSync(file, fixedTime, fixedTime);
  const after = statSync(file, { bigint: true });
  expect(after.ino).not.toBe(before.ino);
  expect(after.size).toBe(before.size);
  expect(after.mtimeMs).toBe(before.mtimeMs);
  expect(await scanExistingLibrary(ctx.handle.db, root, { mode: "apply" })).toMatchObject({
    registered: 0,
    review: 1,
  });
  expect(await counts()).toEqual([1, 1, 1, 1, 1]);
});
it("rejects an audio source modified during inspection", async () => {
  const file = path.join(root.path, "Author - Novel.mp3");
  writeFileSync(file, "original bytes");
  const report = await scanExistingLibrary(
    ctx.handle.db,
    { ...root, domain: "audiobook" },
    {
      mode: "apply",
      probe: async () => {
        writeFileSync(file, "changed bytes and length");
        return JSON.stringify({
          format: {
            format_name: "mp3",
            duration: "60",
            tags: { title: "Novel", artist: "Author" },
          },
          streams: [{ codec_type: "audio", codec_name: "mp3", sample_rate: "44100", channels: 2 }],
        });
      },
    }
  );
  expect(report).toMatchObject({ registered: 0, review: 1 });
  expect(await counts()).toEqual([0, 0, 0, 0, 0]);
  expect(report.examples[0]?.reason).toContain("Source changed");
});
it("does not follow a directory link outside the registered root", async () => {
  const outside = path.join(dir, "outside");
  mkdirSync(outside);
  const file = epub();
  writeFileSync(path.join(outside, "escaped.epub"), readFileSync(file));
  rmSync(file);
  symlinkSync(
    outside,
    path.join(root.path, "escape"),
    process.platform === "win32" ? "junction" : "dir"
  );
  const result = await scanExistingLibrary(ctx.handle.db, root, { mode: "apply" });
  expect(result.registered).toBe(0);
  expect(result.skipped).toBeGreaterThan(0);
  expect(await counts()).toEqual([0, 0, 0, 0, 0]);
});
it("handles an empty root without inventing media", async () => {
  expect(await scanExistingLibrary(ctx.handle.db, root, { mode: "apply" })).toMatchObject({
    examined: 0,
    registered: 0,
    complete: true,
  });
  expect(await counts()).toEqual([0, 0, 0, 0, 0]);
});
it("reports an unavailable root instead of registering anything", async () => {
  rmSync(root.path, { recursive: true });
  await expect(scanExistingLibrary(ctx.handle.db, root, { mode: "apply" })).rejects.toThrow();
  expect(await counts()).toEqual([0, 0, 0, 0, 0]);
});
