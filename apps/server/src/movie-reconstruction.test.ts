import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, sql } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let library: string;
let cookie: string;

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-movie-reconstruction-"));
  library = path.join(tmp, "movies");
  mkdirSync(library);
  dbCtx = await createSqliteTestDb();
  runtime = createRuntime(dbCtx.handle.db, {
    dataDir: tmp,
    libraryRoots: { movie: library, series: path.join(tmp, "series") },
    importRoots: [],
  });
  app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
});

afterEach(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const validNfo = (tmdb = "12345", title = "Authoritative Movie") =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<movie>",
    `  <title>${title}</title>`,
    "  <year>2024</year>",
    `  <uniqueid type=\"tmdb\" default=\"true\">${tmdb}</uniqueid>`,
    '  <uniqueid type="imdb">tt1234567</uniqueid>',
    "</movie>",
  ].join("\n");

async function seedCandidate(
  options: {
    directoryName?: string;
    mediaName?: string;
    mediaBytes?: string;
    nfoName?: string;
    nfo?: string | Buffer;
    extraFiles?: Record<string, string>;
  } = {}
) {
  const directory = path.join(library, options.directoryName ?? "Opaque Folder");
  const mediaPath = path.join(directory, options.mediaName ?? "unhelpful-name.mkv");
  mkdirSync(directory);
  writeFileSync(mediaPath, options.mediaBytes ?? "movie bytes that must never change");
  const actualNfoPath = path.join(directory, options.nfoName ?? "movie.nfo");
  writeFileSync(actualNfoPath, options.nfo ?? validNfo());
  for (const [name, bytes] of Object.entries(options.extraFiles ?? {}))
    writeFileSync(path.join(directory, name), bytes);

  const existingRoot = await dbCtx.handle.db
    .selectFrom("root_folders")
    .select("id")
    .where("domain", "=", "movie")
    .where("path", "=", library)
    .executeTakeFirst();
  const rootId = existingRoot?.id ?? randomUUID();
  const existingProfile = await dbCtx.handle.db
    .selectFrom("representation_profiles")
    .select("id")
    .where("domain", "=", "movie")
    .where("name", "=", "Movie HD")
    .executeTakeFirst();
  const profileId = existingProfile?.id ?? randomUUID();
  const now = nowIso();
  if (!existingRoot)
    await dbCtx.handle.db
      .insertInto("root_folders")
      .values({ id: rootId, domain: "movie", path: library, label: "Movies", created_at: now })
      .execute();
  if (!existingProfile)
    await dbCtx.handle.db
      .insertInto("representation_profiles")
      .values({
        id: profileId,
        name: "Movie HD",
        domain: "movie",
        slots: JSON.stringify([
          {
            key: "1080p",
            label: "1080p",
            qualityProfileId: null,
            rootFolderId: rootId,
            clientTag: null,
            required: true,
          },
        ]),
        is_default: 0,
        created_at: now,
        updated_at: now,
      })
      .execute();

  const scan = await app.inject({
    method: "GET",
    url: "/api/v1/recovery/video/scan?rootId=library%3Amovie&limit=10",
    headers: { cookie },
  });
  expect(scan.statusCode, scan.body).toBe(200);
  const relativePath = path.relative(library, mediaPath).split(path.sep).join("/");
  const candidate = scan
    .json<{ candidates: Array<{ id: string; relativePath: string }> }>()
    .candidates.find((entry) => entry.relativePath === relativePath)!;
  expect(candidate).toBeDefined();
  return {
    candidate,
    mediaPath,
    nfoPath: actualNfoPath,
    profileId,
    rootFolderId: rootId,
    selection: {
      rootId: "library:movie",
      relativePath: candidate.relativePath,
      candidateId: candidate.id,
      representationProfileId: profileId,
      slotKey: "1080p",
    },
  };
}

async function preview(selection: Awaited<ReturnType<typeof seedCandidate>>["selection"]) {
  return app.inject({
    method: "POST",
    url: "/api/v1/recovery/video/reconstruct/preview",
    headers: { cookie },
    payload: selection,
  });
}

async function applyReviewed(
  selection: Awaited<ReturnType<typeof seedCandidate>>["selection"],
  previewToken: string
) {
  return app.inject({
    method: "POST",
    url: "/api/v1/recovery/video/reconstruct/apply",
    headers: { cookie },
    payload: { ...selection, previewToken },
  });
}

async function setObserve(enabled: boolean) {
  const now = nowIso();
  await dbCtx.handle.db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: enabled ? "1" : "0", updated_at: now })
    .onConflict((conflict) =>
      conflict.column("key").doUpdateSet({ value: enabled ? "1" : "0", updated_at: now })
    )
    .execute();
}

async function seedExistingFileAsset(filePath: string) {
  const stat = statSync(filePath);
  await dbCtx.handle.db
    .insertInto("file_assets")
    .values({
      id: randomUUID(),
      path: filePath,
      size_bytes: stat.size,
      mtime: stat.mtime.toISOString(),
      media_info: null,
      discovered_at: nowIso(),
      verified_at: nowIso(),
      missing_since: null,
      created_at: nowIso(),
      updated_at: nowIso(),
      device_id: String(stat.dev),
      inode: String(stat.ino),
      link_count: stat.nlink,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
}

describe("bounded Movie first-run reconstruction", () => {
  it.each([false, true])("preserves recovery admission and idempotence (profile missing before apply: %s)", async (missingBeforeApply) => {
    const seeded = await seedCandidate();
    const db = dbCtx.handle.db;
    const qualityId = randomUUID();
    const now = nowIso();
    await db
      .insertInto("quality_profiles")
      .values({
        id: qualityId,
        name: "Recovery policy",
        items: "[]",
        cutoff: "SD",
        upgrades_allowed: 1,
        min_format_score: 0,
        cutoff_format_score: null,
        format_scores: "{}",
        size_limits: "{}",
        created_at: now,
        updated_at: now,
      })
      .execute();
    const profile = await db
      .selectFrom("representation_profiles")
      .select("slots")
      .where("id", "=", seeded.profileId)
      .executeTakeFirstOrThrow();
    const slots = JSON.parse(profile.slots) as Array<Record<string, unknown>>;
    await db
      .updateTable("representation_profiles")
      .set({
        slots: JSON.stringify(slots.map((slot) => ({ ...slot, qualityProfileId: qualityId }))),
      })
      .where("id", "=", seeded.profileId)
      .execute();
    const reviewed = await preview(seeded.selection);
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const beforeIdentities = await db.selectFrom("media_identities").selectAll().execute();
    const beforeFiles = await db.selectFrom("file_assets").selectAll().execute();
    const paths = [seeded.mediaPath];
    const bytes = paths.map((file) => readFileSync(file));
    if (!missingBeforeApply) {
      const accepted = await applyReviewed(seeded.selection, reviewed.json().previewToken);
      expect(accepted.statusCode, accepted.body).toBe(200);
      const representations = await db.selectFrom("movie_representations").selectAll().execute();
      expect(representations).toHaveLength(paths.length);
      expect(representations.every((row) => row.quality_profile_id === qualityId)).toBe(true);
      expect((await db.selectFrom("quality_profiles").select("updated_at").where("id", "=", qualityId).executeTakeFirstOrThrow()).updated_at).toBe(now);
      await db.deleteFrom("quality_profiles").where("id", "=", qualityId).execute();
      const retry = await applyReviewed(seeded.selection, reviewed.json().previewToken);
      expect(retry.statusCode, retry.body).toBe(200);
      expect(retry.json().status).toBe("already-reconstructed");
      expect(await db.selectFrom("movie_representations").selectAll().execute()).toEqual(representations);
      expect(paths.map((file) => readFileSync(file))).toEqual(bytes);
      return;
    }
    await db.deleteFrom("quality_profiles").where("id", "=", qualityId).execute();
    const refused = await applyReviewed(seeded.selection, reviewed.json().previewToken);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.body).toMatch(/quality profile/i);
    expect(await db.selectFrom("media_identities").selectAll().execute()).toEqual(beforeIdentities);
    expect(await db.selectFrom("file_assets").selectAll().execute()).toEqual(beforeFiles);
    expect(paths.map((file) => readFileSync(file))).toEqual(bytes);
  });

  it("previews one NFO-authoritative Movie without exposing host paths or mutating media bytes", async () => {
    const seeded = await seedCandidate();
    const before = await import("node:fs/promises").then((fs) => fs.readFile(seeded.mediaPath));

    const response = await preview(seeded.selection);

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      status: "ready",
      identity: {
        title: "Authoritative Movie",
        year: 2024,
        aliases: [
          { provider: "tmdb", namespace: "movie", value: "12345" },
          { provider: "imdb", namespace: "movie", value: "tt1234567" },
        ],
      },
      selection: { representationProfileId: seeded.profileId, slotKey: "1080p" },
      source: { rootId: "library:movie", relativePath: seeded.candidate.relativePath },
      mediaBytesMutated: false,
    });
    expect(response.json().mediaSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(response.json().nfoSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(response.json().previewToken).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(response.body).not.toContain(tmp);
    expect(response.body).not.toContain(seeded.mediaPath);
    expect(response.body).not.toContain(seeded.nfoPath);
    expect(await import("node:fs/promises").then((fs) => fs.readFile(seeded.mediaPath))).toEqual(
      before
    );
  });

  it("atomically creates the bounded Movie graph from a fenced preview without changing media bytes", async () => {
    const seeded = await seedCandidate();
    const before = await import("node:fs/promises").then((fs) => fs.readFile(seeded.mediaPath));
    const reviewed = await preview(seeded.selection);
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const previewToken = reviewed.json<{ previewToken: string }>().previewToken;

    const response = await applyReviewed(seeded.selection, previewToken);

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      status: "reconstructed",
      identity: { title: "Authoritative Movie", year: 2024 },
      selection: { representationProfileId: seeded.profileId, slotKey: "1080p" },
      source: { rootId: "library:movie", relativePath: seeded.candidate.relativePath },
      mediaBytesMutated: false,
    });
    expect(response.body).not.toContain(tmp);

    const identities = await dbCtx.handle.db.selectFrom("media_identities").selectAll().execute();
    expect(identities).toHaveLength(1);
    expect(identities[0]!.kind).toBe("movie");
    expect(await dbCtx.handle.db.selectFrom("movies").selectAll().execute()).toEqual([
      expect.objectContaining({
        identity_id: identities[0]!.id,
        title: "Authoritative Movie",
        year: 2024,
        representation_profile_id: seeded.profileId,
        // rebuilt from media: keeps the pre-0131 rule (owner decision 2026-10-28)
        minimum_availability: "legacy_status",
      }),
    ]);
    expect(await dbCtx.handle.db.selectFrom("external_aliases").selectAll().execute()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          identity_id: identities[0]!.id,
          provider: "tmdb",
          value: "12345",
        }),
        expect.objectContaining({
          identity_id: identities[0]!.id,
          provider: "imdb",
          value: "tt1234567",
        }),
      ])
    );
    const editions = await dbCtx.handle.db.selectFrom("movie_editions").selectAll().execute();
    expect(editions).toEqual([
      expect.objectContaining({ movie_identity_id: identities[0]!.id, is_default: 1, name: null }),
    ]);
    const representations = await dbCtx.handle.db
      .selectFrom("movie_representations")
      .selectAll()
      .execute();
    expect(representations).toEqual([
      expect.objectContaining({ edition_id: editions[0]!.id, slot_key: "1080p", status: "filled" }),
    ]);
    const assets = await dbCtx.handle.db.selectFrom("file_assets").selectAll().execute();
    expect(assets).toHaveLength(1);
    expect(assets[0]!.path).toBe(seeded.mediaPath);
    expect(
      await dbCtx.handle.db.selectFrom("movie_representation_files").selectAll().execute()
    ).toEqual([{ representation_id: representations[0]!.id, file_asset_id: assets[0]!.id }]);
    expect(await dbCtx.handle.db.selectFrom("movie_edition_files").selectAll().execute()).toEqual([
      { edition_id: editions[0]!.id, file_asset_id: assets[0]!.id },
    ]);
    expect(await dbCtx.handle.db.selectFrom("ownership_claims").selectAll().execute()).toEqual([
      expect.objectContaining({ owner_kind: "library", owner_ref: assets[0]!.id, active: 1 }),
    ]);
    const events = await dbCtx.handle.db
      .selectFrom("events")
      .selectAll()
      .where("type", "=", "recovery.movie.reconstructed")
      .execute();
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).not.toContain(tmp);
    expect(events[0]!.payload).not.toContain(seeded.mediaPath);
    expect(JSON.parse(events[0]!.payload)).toMatchObject({
      mediaSha256: reviewed.json().mediaSha256,
      nfoSha256: reviewed.json().nfoSha256,
      mediaBytesMutated: false,
    });
    expect(await import("node:fs/promises").then((fs) => fs.readFile(seeded.mediaPath))).toEqual(
      before
    );
  });

  it("allows fenced preview in Observe but centrally denies apply", async () => {
    const seeded = await seedCandidate();
    await setObserve(true);
    const reviewed = await preview(seeded.selection);
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const applied = await applyReviewed(seeded.selection, reviewed.json().previewToken);
    expect(applied.statusCode, applied.body).toBe(503);
    expect(applied.json().code).toBe("EFFECT_DENIED");
    expect(await dbCtx.handle.db.selectFrom("media_identities").select("id").execute()).toEqual([]);
  });

  it.each([
    ["a malformed root", "<notmovie><title>No</title></notmovie>"],
    [
      "a DTD or entity declaration",
      '<!DOCTYPE movie [<!ENTITY xxe SYSTEM "file:///secret">]><movie><title>&xxe;</title><year>2024</year><uniqueid type="tmdb">1</uniqueid></movie>',
    ],
    ["no explicit provider identity", "<movie><title>No Provider</title><year>2024</year></movie>"],
    [
      "an invalid provider identity",
      '<movie><title>Bad Provider</title><year>2024</year><uniqueid type="tmdb">../1</uniqueid></movie>',
    ],
  ])("fails closed on %s", async (_label, nfo) => {
    const seeded = await seedCandidate({ nfo });
    const response = await preview(seeded.selection);
    expect(response.statusCode, response.body).toBe(409);
    expect(await dbCtx.handle.db.selectFrom("media_identities").select("id").execute()).toEqual([]);
  });

  it("rejects oversized NFOs and ambiguous directory evidence", async () => {
    const oversized = await seedCandidate({ nfo: " ".repeat(256 * 1024 + 1) });
    expect((await preview(oversized.selection)).statusCode).toBe(409);
  });

  it("rejects an authoritative NFO that is not valid UTF-8", async () => {
    const seeded = await seedCandidate({ nfo: Buffer.from([0xc3, 0x28]) });
    const response = await preview(seeded.selection);
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().message).toContain("valid UTF-8");
    expect(await dbCtx.handle.db.selectFrom("media_identities").select("id").execute()).toEqual([]);
  });

  it("rejects multiple videos or NFOs in the candidate directory", async () => {
    const seeded = await seedCandidate({
      extraFiles: { "another.mp4": "other movie", "unhelpful-name.nfo": validNfo() },
    });
    const response = await preview(seeded.selection);
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().message).toContain("exactly one video");
  });

  it("requires an explicit Movie profile slot whose root matches the registered root", async () => {
    const seeded = await seedCandidate();
    const missingSlot = await preview({ ...seeded.selection, slotKey: "2160p" });
    expect(missingSlot.statusCode, missingSlot.body).toBe(409);
    const otherRootId = randomUUID();
    const now = nowIso();
    await dbCtx.handle.db
      .insertInto("root_folders")
      .values({
        id: otherRootId,
        domain: "movie",
        path: path.join(tmp, "other-movies"),
        label: "Other",
        created_at: now,
      })
      .execute();
    await dbCtx.handle.db
      .updateTable("representation_profiles")
      .set({
        slots: JSON.stringify([
          {
            key: "1080p",
            label: "1080p",
            qualityProfileId: null,
            rootFolderId: otherRootId,
            clientTag: null,
            required: true,
          },
        ]),
        updated_at: now,
      })
      .where("id", "=", seeded.profileId)
      .execute();
    const wrongRoot = await preview(seeded.selection);
    expect(wrongRoot.statusCode, wrongRoot.body).toBe(409);
  });

  it("rejects selected slot configuration drift after preview", async () => {
    const seeded = await seedCandidate();
    const reviewed = await preview(seeded.selection);
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    await dbCtx.handle.db
      .updateTable("representation_profiles")
      .set({
        slots: JSON.stringify([
          {
            key: "1080p",
            label: "1080p",
            qualityProfileId: randomUUID(),
            rootFolderId: seeded.rootFolderId,
            clientTag: null,
            required: true,
          },
        ]),
        updated_at: nowIso(),
      })
      .where("id", "=", seeded.profileId)
      .execute();

    const response = await applyReviewed(seeded.selection, reviewed.json().previewToken);
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().message).toContain("changed");
  });

  it("rejects an NFO provider identity that is already registered", async () => {
    const seeded = await seedCandidate();
    const now = nowIso();
    const identityId = randomUUID();
    await dbCtx.handle.db
      .insertInto("media_identities")
      .values({ id: identityId, kind: "movie", created_at: now, updated_at: now })
      .execute();
    await dbCtx.handle.db
      .insertInto("external_aliases")
      .values({
        id: randomUUID(),
        identity_id: identityId,
        provider: "tmdb",
        namespace: "movie",
        value: "12345",
        confidence: 1,
        verified_at: now,
        created_at: now,
      })
      .execute();
    const response = await preview(seeded.selection);
    expect(response.statusCode, response.body).toBe(409);
  });

  it("rejects a candidate that already has file inventory before preview", async () => {
    const seeded = await seedCandidate();
    await seedExistingFileAsset(seeded.mediaPath);

    const response = await preview(seeded.selection);

    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().message).toContain("inventory");
  });

  it("rejects file-inventory ownership races after preview", async () => {
    const seeded = await seedCandidate();
    const reviewed = await preview(seeded.selection);
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    await seedExistingFileAsset(seeded.mediaPath);

    const response = await applyReviewed(seeded.selection, reviewed.json().previewToken);

    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().message).toContain("inventory");
    expect(await dbCtx.handle.db.selectFrom("movies").select("identity_id").execute()).toEqual([]);
  });

  it.each(["media", "nfo"] as const)("rejects %s hash drift after preview", async (kind) => {
    const seeded = await seedCandidate();
    const reviewed = await preview(seeded.selection);
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    const target = kind === "media" ? seeded.mediaPath : seeded.nfoPath;
    const before = readFileSync(target);
    const changed = Buffer.from(before);
    const finalByte = Math.max(0, changed.length - 1);
    changed[finalByte] = changed[finalByte]! ^ 1;
    writeFileSync(target, changed);
    const response = await applyReviewed(seeded.selection, reviewed.json().previewToken);
    expect(response.statusCode, response.body).toBe(409);
    expect(await dbCtx.handle.db.selectFrom("movies").select("identity_id").execute()).toEqual([]);
  });

  it("rejects a reviewed candidate whose directory becomes a symlink escape before apply", async () => {
    const seeded = await seedCandidate();
    const reviewed = await preview(seeded.selection);
    expect(reviewed.statusCode, reviewed.body).toBe(200);

    const originalDirectory = path.dirname(seeded.mediaPath);
    const parkedDirectory = path.join(tmp, "parked-original");
    const outsideDirectory = path.join(tmp, "outside-library");
    const mediaBytes = readFileSync(seeded.mediaPath);
    renameSync(originalDirectory, parkedDirectory);
    mkdirSync(outsideDirectory);
    writeFileSync(path.join(outsideDirectory, path.basename(seeded.mediaPath)), mediaBytes);
    writeFileSync(path.join(outsideDirectory, "movie.nfo"), validNfo());
    symlinkSync(
      outsideDirectory,
      originalDirectory,
      process.platform === "win32" ? "junction" : "dir"
    );

    const response = await applyReviewed(seeded.selection, reviewed.json().previewToken);
    expect(response.statusCode, response.body).toBe(409);
    expect(response.body).not.toContain(outsideDirectory);
    expect(await dbCtx.handle.db.selectFrom("movies").select("identity_id").execute()).toEqual([]);
  });

  it("rolls every canonical write back when the final audit insert fails", async () => {
    const seeded = await seedCandidate();
    const reviewed = await preview(seeded.selection);
    expect(reviewed.statusCode, reviewed.body).toBe(200);
    await sql`
      create trigger fail_movie_reconstruction_audit
      before insert on events
      when new.type = 'recovery.movie.reconstructed'
      begin
        select raise(abort, 'forced audit failure');
      end
    `.execute(dbCtx.handle.db);
    const response = await applyReviewed(seeded.selection, reviewed.json().previewToken);
    expect(response.statusCode, response.body).toBe(409);
    for (const table of [
      "movies",
      "movie_editions",
      "movie_representations",
      "file_assets",
      "ownership_claims",
    ] as const)
      expect(await dbCtx.handle.db.selectFrom(table).selectAll().execute()).toEqual([]);
    expect(await dbCtx.handle.db.selectFrom("media_identities").selectAll().execute()).toEqual([]);
    expect(await dbCtx.handle.db.selectFrom("external_aliases").selectAll().execute()).toEqual([]);
  });

  it("makes identical concurrent apply and later retry deterministic and idempotent", async () => {
    const seeded = await seedCandidate();
    const reviewed = await preview(seeded.selection);
    const token = reviewed.json().previewToken;
    const concurrent = await Promise.all([
      applyReviewed(seeded.selection, token),
      applyReviewed(seeded.selection, token),
    ]);
    expect(concurrent.map((response) => response.statusCode)).toEqual([200, 200]);
    expect(concurrent.map((response) => response.json().status).sort()).toEqual([
      "already-reconstructed",
      "reconstructed",
    ]);
    const retry = await applyReviewed(seeded.selection, token);
    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json().status).toBe("already-reconstructed");
    expect(await dbCtx.handle.db.selectFrom("movies").select("identity_id").execute()).toHaveLength(
      1
    );
  });

  it.each([
    "movie",
    "edition",
    "representation",
    "asset",
    "representation mapping",
    "edition mapping",
    "ownership",
  ] as const)(
    "rejects an idempotent retry when the reconstructed %s graph is inconsistent",
    async (part) => {
      const seeded = await seedCandidate();
      const reviewed = await preview(seeded.selection);
      const token = reviewed.json().previewToken;
      const first = await applyReviewed(seeded.selection, token);
      expect(first.statusCode, first.body).toBe(200);

      if (part === "movie") {
        await dbCtx.handle.db.updateTable("movies").set({ title: "Tampered" }).execute();
      } else if (part === "edition") {
        await dbCtx.handle.db.updateTable("movie_editions").set({ is_default: 0 }).execute();
      } else if (part === "representation") {
        await dbCtx.handle.db
          .updateTable("movie_representations")
          .set({ slot_key: "tampered" })
          .execute();
      } else if (part === "asset") {
        await dbCtx.handle.db.updateTable("file_assets").set({ path: "tampered" }).execute();
      } else if (part === "representation mapping") {
        await dbCtx.handle.db.deleteFrom("movie_representation_files").execute();
      } else if (part === "edition mapping") {
        await dbCtx.handle.db.deleteFrom("movie_edition_files").execute();
      } else {
        await dbCtx.handle.db.deleteFrom("ownership_claims").execute();
      }

      const retry = await applyReviewed(seeded.selection, token);
      expect(retry.statusCode, retry.body).toBe(409);
      expect(retry.json().message).toContain("different evidence");
    }
  );

  it.each(["malformed JSON", "event identity", "fenced evidence"] as const)(
    "rejects an idempotent retry when its audit payload has tampered %s",
    async (part) => {
      const seeded = await seedCandidate();
      const reviewed = await preview(seeded.selection);
      const token = reviewed.json().previewToken;
      const first = await applyReviewed(seeded.selection, token);
      expect(first.statusCode, first.body).toBe(200);
      const event = await dbCtx.handle.db
        .selectFrom("events")
        .select(["id", "payload"])
        .where("type", "=", "recovery.movie.reconstructed")
        .executeTakeFirstOrThrow();
      const payload = JSON.parse(event.payload) as Record<string, unknown>;
      if (part === "event identity") payload.eventId = randomUUID();
      if (part === "fenced evidence") payload.mediaEvidence = { deviceId: "tampered" };
      await dbCtx.handle.db
        .updateTable("events")
        .set({ payload: part === "malformed JSON" ? "{" : JSON.stringify(payload) })
        .where("id", "=", event.id)
        .execute();

      const retry = await applyReviewed(seeded.selection, token);
      expect(retry.statusCode, retry.body).toBe(409);
      expect(retry.json().message).toContain("different evidence");
    }
  );

  it("lets only one different physical file claim the same provider identity concurrently", async () => {
    const first = await seedCandidate({ directoryName: "First" });
    const second = await seedCandidate({ directoryName: "Second", mediaBytes: "different bytes" });
    const firstPreview = await preview(first.selection);
    const secondPreview = await preview(second.selection);
    expect(firstPreview.statusCode, firstPreview.body).toBe(200);
    expect(secondPreview.statusCode, secondPreview.body).toBe(200);
    const attempts = await Promise.all([
      applyReviewed(first.selection, firstPreview.json().previewToken),
      applyReviewed(second.selection, secondPreview.json().previewToken),
    ]);
    expect(attempts.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    expect(await dbCtx.handle.db.selectFrom("movies").select("identity_id").execute()).toHaveLength(
      1
    );
    expect(
      await dbCtx.handle.db.selectFrom("external_aliases").select("id").execute()
    ).toHaveLength(2);
  });
});
