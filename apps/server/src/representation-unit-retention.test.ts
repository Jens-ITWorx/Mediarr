import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, sql } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  BookRepository,
  IdentityRepository,
  MusicRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import {
  evaluateRetentionUnit,
  loadRetentionUnit,
  retireRetentionUnit,
  type RetentionUnitView,
} from "./services/representationUnitRetention.js";

/**
 * Ledger #42 — slot lifecycle (grace / protect / postpone + narrowing conditions) for the
 * multi-file representation units of music renditions, audiobook editions and ebook format sets.
 */
let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string;
let adminCookie: string, viewerCookie: string;
const PASSWORD = "correct-horse-battery";
const DAY = 86_400_000;
const old = () => new Date(Date.now() - 40 * DAY).toISOString();

async function setMode(mode: string) {
  await dbCtx.handle.db
    .insertInto("app_settings")
    .values({ key: "runtime.mode", value: mode, updated_at: nowIso() })
    .onConflict((c) => c.column("key").doUpdateSet({ value: mode, updated_at: nowIso() }))
    .execute();
}

async function asset(name: string, bytes: string, createdAt = old()) {
  const dir = path.join(tmp, randomUUID().slice(0, 8));
  mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, name);
  writeFileSync(filePath, bytes);
  const id = randomUUID();
  const now = nowIso();
  await dbCtx.handle.db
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
      created_at: createdAt,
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

async function seedAudiobook(parts: { createdAt?: string }[] = [{}, {}, {}]) {
  const db = dbCtx.handle.db;
  const books = new BookRepository(db);
  const author = await books.createAuthor({ name: `Author ${randomUUID().slice(0, 6)}` });
  const workId = await books.addWork(author, { title: `Listen ${randomUUID().slice(0, 6)}` });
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
      expected_part_count: parts.length,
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
      quality: null,
      source: "acquired",
      total_duration_seconds: null,
      part_count: parts.length,
      is_default: 1,
      status: "filled",
      provenance: null,
      created_at: now,
      updated_at: now,
    })
    .execute();
  const files = [];
  for (const [index, part] of parts.entries()) {
    const file = await asset(`part${index + 1}.mp3`, `part-${index + 1}-bytes`, part.createdAt);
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
    files.push(file);
  }
  return { editionId, workId, files };
}

async function seedBook() {
  const books = new BookRepository(dbCtx.handle.db);
  const author = await books.createAuthor({ name: `Author ${randomUUID().slice(0, 6)}` });
  const workId = await books.addWork(author, { title: `Read ${randomUUID().slice(0, 6)}` });
  const editionId = await books.addEdition(workId, { kind: "ebook" });
  const epub = await asset("book.epub", "epub-bytes");
  const pdf = await asset("book.pdf", "pdf-bytes");
  await books.attachFormatAsset(editionId, epub.id, "epub");
  await books.attachFormatAsset(editionId, pdf.id, "pdf");
  await dbCtx.handle.db
    .updateTable("works")
    .set({ monitored: 1 })
    .where("identity_id", "=", workId)
    .execute();
  return { workId, files: [epub, pdf] };
}

async function seedRendition(retention: Record<string, unknown>) {
  const db = dbCtx.handle.db;
  const music = new MusicRepository(db);
  const artist = await music.createArtist({ name: `Artist ${randomUUID().slice(0, 6)}` });
  const album = await music.addAlbum(artist, {
    title: `Album ${randomUUID().slice(0, 6)}`,
    tracks: [
      { disc: 1, track: 1, title: "One" },
      { disc: 1, track: 2, title: "Two" },
    ],
  });
  await db
    .updateTable("album_groups")
    .set({ monitored: 1 })
    .where("identity_id", "=", album.albumId)
    .execute();
  const primary = [await asset("01.flac", "one-flac"), await asset("02.flac", "two-flac")];
  await music.mapFileToTracks(primary[0]!.id, [album.trackIds[0]!]);
  await music.mapFileToTracks(primary[1]!.id, [album.trackIds[1]!]);
  const root = await new RootFolderRepository(db).create({
    domain: "music",
    path: path.join(tmp, `lossy-${randomUUID().slice(0, 6)}`),
    label: `Lossy ${randomUUID().slice(0, 6)}`,
  });
  const audioTarget = { version: 1 as const, tier: "lossy" as const, codec: "mp3" };
  const profileId = await new RepresentationProfileRepository(db).create({
    domain: "music",
    name: `Portable ${randomUUID().slice(0, 6)}`,
    slots: [
      {
        key: "portable",
        label: "Portable",
        rootFolderId: root,
        audioTarget,
        qualityProfileId: null,
        clientTag: null,
        required: false,
        lifecycle: {
          subtitlesEnabled: false,
          subtitleProfileId: null,
          publishToMediaServer: true,
          publishToTdarr: false,
          retention: { mode: "managed", minimumAgeDays: 7, gracePeriodDays: 0, ...retention },
        },
      } as never,
    ],
  });
  const representationId = randomUUID();
  await db
    .insertInto("music_representations")
    .values({
      id: representationId,
      edition_id: album.editionId,
      profile_id: profileId,
      root_folder_id: root,
      slot_key: "portable",
      audio_target: JSON.stringify(audioTarget),
      configuration_revision: "a".repeat(64),
      status: "prepared",
      created_at: nowIso(),
    })
    .execute();
  const rendition = [await asset("01.mp3", "one-mp3"), await asset("02.mp3", "two-mp3")];
  for (const [index, file] of rendition.entries())
    await db
      .insertInto("music_representation_files")
      .values({
        representation_id: representationId,
        edition_id: album.editionId,
        track_id: album.trackIds[index]!,
        file_asset_id: file.id,
      })
      .execute();
  return { ...album, representationId, primary, rendition };
}

const call = (cookie: string, method: string, url: string, payload?: unknown) =>
  app.inject({
    method: method as "GET",
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(payload !== undefined ? { payload: payload as never } : {}),
  });
const units = async (domain: string, parentId: string) => {
  const response = await call(adminCookie, "GET", `/representation-units/${domain}?parentId=${parentId}`);
  expect(response.statusCode, response.body).toBe(200);
  return response.json().units as RetentionUnitView[];
};
const unit = async (domain: string, parentId: string) => {
  const list = await units(domain, parentId);
  expect(list).toHaveLength(1);
  return list[0]!;
};
const setPolicy = (domain: string, policy: Record<string, unknown>) =>
  call(adminCookie, "PUT", `/representation-units/${domain}/policy`, {
    mode: "managed",
    minimumAgeDays: 7,
    gracePeriodDays: 0,
    requireStoragePressure: false,
    ...policy,
  });
const retire = (domain: string, unitId: string, expectedRevision: string, cookie = adminCookie) =>
  call(cookie, "POST", `/representation-units/${domain}/${unitId}/retire`, { expectedRevision });
const tombstones = (ref: string) =>
  dbCtx.handle.db
    .selectFrom("deletion_tombstones")
    .select(["resource_ref", "reason"])
    .where("resource_ref", "like", `${ref}%`)
    .execute();

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-unit-retention-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: PASSWORD },
  });
  adminCookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  const created = await call(adminCookie, "POST", "/admin/users", {
    username: "viewer",
    password: PASSWORD,
    role: "user",
    adminPassword: PASSWORD,
  });
  expect(created.statusCode, created.body).toBeLessThan(300);
  const login = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username: "viewer", password: PASSWORD },
  });
  viewerCookie = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  await runtime.mode.setObserve(false);
}, 120_000);
afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(async () => {
  await setMode("normal");
  await setPolicy("audiobook-edition", { mode: "keep" });
  await setPolicy("book", { mode: "keep" });
});

describe("audiobook edition units (multi-part, atomic)", () => {
  it("keeps by default and offers nothing while the policy is keep", async () => {
    const { editionId, files } = await seedAudiobook();
    const view = await unit("audiobook-edition", editionId);
    expect(view).toMatchObject({ state: "keep", actionable: false, fileCount: 3 });
    const response = await retire("audiobook-edition", editionId, view.revision);
    expect(response.json()).toMatchObject({ status: "review_required" });
    for (const file of files) expect(existsSync(file.filePath)).toBe(true);
  });

  it("ages a unit from its youngest part: one young part keeps the whole edition", async () => {
    await setPolicy("audiobook-edition", {});
    const { editionId } = await seedAudiobook([{}, {}, { createdAt: nowIso() }]);
    const view = await unit("audiobook-edition", editionId);
    expect(view).toMatchObject({ state: "aging", actionable: false });
  });

  it("grace keeps an eligible unit until the window ends", async () => {
    await setPolicy("audiobook-edition", { gracePeriodDays: 60 });
    const { editionId } = await seedAudiobook();
    const view = await unit("audiobook-edition", editionId);
    expect(view.state).toBe("grace");
    expect(view.actionable).toBe(false);
    expect(Date.parse(view.graceUntil!)).toBeGreaterThan(Date.now());
  });

  it("retires every part as one journaled unit and stops monitoring with a retention tombstone", async () => {
    await setPolicy("audiobook-edition", {});
    const { editionId, files } = await seedAudiobook();
    const view = await unit("audiobook-edition", editionId);
    expect(view).toMatchObject({ state: "actionable", actionable: true, fileCount: 3 });
    const response = await retire("audiobook-edition", editionId, view.revision);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ status: "retired", filesRecycled: 3, tombstoneRecorded: true });
    expect(JSON.stringify(response.json())).not.toContain(tmp);
    for (const file of files) expect(existsSync(file.filePath)).toBe(false);
    const edition = await dbCtx.handle.db
      .selectFrom("audiobook_editions")
      .select("monitored")
      .where("identity_id", "=", editionId)
      .executeTakeFirstOrThrow();
    expect(edition.monitored).toBe(0);
    expect(await tombstones(`audiobook-edition:${editionId}`)).toEqual([
      { resource_ref: `audiobook-edition:${editionId}`, reason: "retention_pruned" },
    ]);
  });

  it("protect and postpone hold the whole unit; clearing restores it", async () => {
    await setPolicy("audiobook-edition", {});
    const { editionId, files } = await seedAudiobook();
    const protect = await call(adminCookie, "PUT", `/representation-units/audiobook-edition/${editionId}/hold`, {
      mode: "protect",
      reason: "Favourite narrator",
    });
    expect(protect.statusCode, protect.body).toBe(200);
    let view = await unit("audiobook-edition", editionId);
    expect(view).toMatchObject({ state: "protected", actionable: false, reason: "Favourite narrator" });
    expect((await retire("audiobook-edition", editionId, view.revision)).json()).toMatchObject({
      status: "review_required",
    });
    for (const file of files) expect(existsSync(file.filePath)).toBe(true);

    const past = await call(adminCookie, "PUT", `/representation-units/audiobook-edition/${editionId}/hold`, {
      mode: "postpone",
      until: new Date(Date.now() - DAY).toISOString(),
    });
    expect(past.statusCode).toBe(400);
    const postpone = await call(adminCookie, "PUT", `/representation-units/audiobook-edition/${editionId}/hold`, {
      mode: "postpone",
      until: new Date(Date.now() + 7 * DAY).toISOString(),
    });
    expect(postpone.statusCode, postpone.body).toBe(200);
    view = await unit("audiobook-edition", editionId);
    expect(view.state).toBe("postponed");

    const cleared = await call(adminCookie, "DELETE", `/representation-units/audiobook-edition/${editionId}/hold`);
    expect(cleared.json()).toEqual({ cleared: true });
    view = await unit("audiobook-edition", editionId);
    expect(view.state).toBe("actionable");
  });

  it("refuses drift: a changed file or policy after review leaves every file in place", async () => {
    await setPolicy("audiobook-edition", {});
    const { editionId, files } = await seedAudiobook();
    const view = await unit("audiobook-edition", editionId);
    await dbCtx.handle.db
      .updateTable("file_assets")
      .set({ size_bytes: 999 })
      .where("id", "=", files[1]!.id)
      .execute();
    const drifted = await retire("audiobook-edition", editionId, view.revision);
    expect(drifted.json()).toMatchObject({ status: "review_required" });
    expect(drifted.json().reason).toMatch(/changed since review/);
    // the revision now matches Media Truth, but the bytes on disk do not
    const fresh = await unit("audiobook-edition", editionId);
    const disk = await retire("audiobook-edition", editionId, fresh.revision);
    expect(disk.json()).toMatchObject({ status: "review_required" });
    expect(disk.json().reason).toMatch(/not the file Media Truth recorded|changed on disk/);
    for (const file of files) expect(existsSync(file.filePath)).toBe(true);

    const policyDrift = await seedAudiobook();
    const before = await unit("audiobook-edition", policyDrift.editionId);
    await setPolicy("audiobook-edition", { minimumAgeDays: 8 });
    expect((await retire("audiobook-edition", policyDrift.editionId, before.revision)).json()).toMatchObject({
      status: "review_required",
    });
    for (const file of policyDrift.files) expect(existsSync(file.filePath)).toBe(true);
  });

  it("Safe Mode plans only; deny-all refuses retirement and hold writes", async () => {
    await setPolicy("audiobook-edition", {});
    const { editionId, files } = await seedAudiobook();
    const view = await unit("audiobook-edition", editionId);
    await setMode("safe");
    expect((await retire("audiobook-edition", editionId, view.revision)).json()).toMatchObject({
      status: "plan_only",
    });
    for (const file of files) expect(existsSync(file.filePath)).toBe(true);
    await setMode("normal");
    await runtime.mode.setObserve(true);
    try {
      expect((await retire("audiobook-edition", editionId, view.revision)).statusCode).toBe(503);
      const hold = await call(adminCookie, "PUT", `/representation-units/audiobook-edition/${editionId}/hold`, {
        mode: "protect",
      });
      expect(hold.statusCode).toBe(503);
      expect((await setPolicy("audiobook-edition", { mode: "keep" })).statusCode).toBe(503);
    } finally {
      await runtime.mode.setObserve(false);
    }
    for (const file of files) expect(existsSync(file.filePath)).toBe(true);
  });

  it("requires an administrator for every lifecycle route", async () => {
    const { editionId } = await seedAudiobook();
    const view = await unit("audiobook-edition", editionId);
    for (const [method, url, payload] of [
      ["GET", `/representation-units/audiobook-edition?parentId=${editionId}`, undefined],
      ["GET", "/representation-units/book/policy", undefined],
      ["PUT", "/representation-units/book/policy", { mode: "managed", minimumAgeDays: 1 }],
      ["PUT", `/representation-units/audiobook-edition/${editionId}/hold`, { mode: "protect" }],
      ["DELETE", `/representation-units/audiobook-edition/${editionId}/hold`, undefined],
      ["POST", `/representation-units/audiobook-edition/${editionId}/retire`, { expectedRevision: view.revision }],
    ] as const) {
      const response = await call(viewerCookie, method, url, payload);
      expect(response.statusCode, `${method} ${url}`).toBe(403);
    }
  });
});

describe("book format units", () => {
  it("retires a Work's ebook formats together through the reviewed book deletion", async () => {
    await setPolicy("book", {});
    const { workId, files } = await seedBook();
    const view = await unit("book", workId);
    expect(view).toMatchObject({ state: "actionable", fileCount: 2 });
    const response = await retire("book", workId, view.revision);
    expect(response.json()).toMatchObject({ status: "retired", filesRecycled: 2 });
    for (const file of files) expect(existsSync(file.filePath)).toBe(false);
    const work = await dbCtx.handle.db
      .selectFrom("works")
      .select("monitored")
      .where("identity_id", "=", workId)
      .executeTakeFirstOrThrow();
    expect(work.monitored).toBe(0);
  });

  it("refuses a unit whose file is shared with another library item", async () => {
    await setPolicy("book", {});
    const { workId, files } = await seedBook();
    const other = await seedBook();
    const books = new BookRepository(dbCtx.handle.db);
    const otherEdition = await dbCtx.handle.db
      .selectFrom("book_editions")
      .select("id")
      .where("work_identity_id", "=", other.workId)
      .executeTakeFirstOrThrow();
    await books.attachFormatAsset(otherEdition.id, files[0]!.id, "epub");
    const view = await unit("book", workId);
    expect((await retire("book", workId, view.revision)).json()).toMatchObject({ status: "review_required" });
    for (const file of files) expect(existsSync(file.filePath)).toBe(true);
  });
});

describe("review-time identity, atomicity and in-flight work (review findings)", () => {
  const monitoredFlags = async (editionId: string, workId: string) => ({
    edition: (
      await dbCtx.handle.db
        .selectFrom("audiobook_editions")
        .select("monitored")
        .where("identity_id", "=", editionId)
        .executeTakeFirstOrThrow()
    ).monitored,
    work: (
      await dbCtx.handle.db
        .selectFrom("works")
        .select("monitored")
        .where("identity_id", "=", workId)
        .executeTakeFirstOrThrow()
    ).monitored,
  });

  it("refuses a same-size in-place rewrite after review", async () => {
    await setPolicy("audiobook-edition", {});
    const { editionId, files } = await seedAudiobook();
    const view = await unit("audiobook-edition", editionId);
    expect(view.actionable).toBe(true);
    const target = files[0]!.filePath;
    const before = statSync(target);
    writeFileSync(target, "PART-1-BYTES"); // same length, different bytes
    utimesSync(target, before.atime, new Date(before.mtimeMs + 60_000));
    const response = await retire("audiobook-edition", editionId, view.revision);
    expect(response.json()).toMatchObject({ status: "review_required" });
    for (const file of files) expect(existsSync(file.filePath)).toBe(true);
    expect(await tombstones(`audiobook-edition:${editionId}`)).toEqual([]);
  });

  it("refuses a new inode at the same path after review", async () => {
    await setPolicy("audiobook-edition", {});
    const { editionId, files } = await seedAudiobook();
    const view = await unit("audiobook-edition", editionId);
    const target = files[1]!.filePath;
    const original = statSync(target, { bigint: true });
    const mtime = statSync(target).mtime;
    // Keep the old inode allocated while creating its replacement.
    renameSync(target, `${target}.before-replacement`);
    writeFileSync(target, "part-2-bytes");
    utimesSync(target, mtime, mtime);
    expect(statSync(target, { bigint: true }).ino).not.toBe(original.ino);
    const response = await retire("audiobook-edition", editionId, view.revision);
    expect(response.json()).toMatchObject({ status: "review_required" });
    for (const file of files) expect(existsSync(file.filePath)).toBe(true);
  });

  it("refuses when Media Truth's recorded device/inode differs from the disk", async () => {
    await setPolicy("audiobook-edition", {});
    const { editionId, files } = await seedAudiobook();
    await dbCtx.handle.db
      .updateTable("file_assets")
      .set({ device_id: "1", inode: "1" })
      .where("id", "=", files[0]!.id)
      .execute();
    const view = await unit("audiobook-edition", editionId);
    expect(view).toMatchObject({ state: "blocked", actionable: false });
    expect(view.reason).toMatch(/not the file Media Truth recorded/);
  });

  it("a shared (hardlinked) part stops the whole unit: nothing recycled, still monitored, no tombstone", async () => {
    await setPolicy("audiobook-edition", {});
    const { editionId, workId, files } = await seedAudiobook();
    const db = dbCtx.handle.db;
    // a second registered file (another Work's ebook format) is a hardlink to the same bytes
    const other = await seedBook();
    const linked = path.join(path.dirname(other.files[0]!.filePath), "linked-part.mp3");
    linkSync(files[0]!.filePath, linked);
    const linkedId = randomUUID();
    const now = nowIso();
    await db
      .insertInto("file_assets")
      .values({
        id: linkedId,
        path: linked,
        size_bytes: statSync(linked).size,
        mtime: null,
        media_info: null,
        discovered_at: now,
        verified_at: null,
        missing_since: null,
        created_at: old(),
        updated_at: now,
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
      })
      .execute();
    const otherEdition = await db
      .selectFrom("book_editions")
      .select("id")
      .where("work_identity_id", "=", other.workId)
      .executeTakeFirstOrThrow();
    await new BookRepository(db).attachFormatAsset(otherEdition.id, linkedId, "pdf");
    // Media Truth records the physical identity of both paths, as a scan would
    for (const [id, filePath] of [
      [files[0]!.id, files[0]!.filePath],
      [linkedId, linked],
    ] as const) {
      const stat = statSync(filePath, { bigint: true });
      await db
        .updateTable("file_assets")
        .set({ device_id: String(stat.dev), inode: String(stat.ino), link_count: Number(stat.nlink) })
        .where("id", "=", id)
        .execute();
    }
    // the ownership graph knows the other owner of the same physical bytes
    await runtime.ownership.ingestLibraryFile(linkedId, linked);
    const view = await unit("audiobook-edition", editionId);
    const response = await retire("audiobook-edition", editionId, view.revision);
    expect(response.json().status).not.toBe("retired");
    expect(response.json().status).toBe("review_required");
    // all-or-nothing: no part was recycled, not even the unshared ones
    for (const file of files) expect(existsSync(file.filePath)).toBe(true);
    expect(existsSync(linked)).toBe(true);
    expect(await monitoredFlags(editionId, workId)).toEqual({ edition: 1, work: 1 });
    expect(await tombstones(`audiobook-edition:${editionId}`)).toEqual([]);
    const parts = await db
      .selectFrom("audiobook_parts as p")
      .innerJoin("audiobook_representations as r", "r.id", "p.representation_id")
      .select("p.file_asset_id")
      .where("r.edition_identity_id", "=", editionId)
      .execute();
    expect(parts.every((part) => part.file_asset_id !== null)).toBe(true);
  });

  it("an audiobook acquisition in flight blocks retirement", async () => {
    await setPolicy("audiobook-edition", {});
    const { editionId, workId, files } = await seedAudiobook();
    const view = await unit("audiobook-edition", editionId);
    const db = dbCtx.handle.db;
    await sql`pragma foreign_keys = off`.execute(db);
    try {
      await db
        .insertInto("audiobook_acquisition_intents")
        .values({
          grab_id: randomUUID(),
          edition_identity_id: editionId,
          payload: "{}",
          status: "pending",
          plan_id: null,
          representation_id: null,
          created_at: nowIso(),
          updated_at: nowIso(),
          completed_at: null,
        })
        .execute();
    } finally {
      await sql`pragma foreign_keys = on`.execute(db);
    }
    const response = await retire("audiobook-edition", editionId, view.revision);
    expect(response.json()).toMatchObject({ status: "review_required" });
    expect(response.json().reason).toMatch(/still in progress/);
    for (const file of files) expect(existsSync(file.filePath)).toBe(true);
    expect(await monitoredFlags(editionId, workId)).toEqual({ edition: 1, work: 1 });
  });

  it("a Work with audiobook editions keeps its ebooks: audiobook hunting is never stopped", async () => {
    await setPolicy("book", {});
    const { workId, files } = await seedBook();
    // an audiobook edition of the same Work (hunted only while works.monitored = 1)
    const db = dbCtx.handle.db;
    const audiobookId = await new IdentityRepository(db).create("audiobook-edition");
    await db
      .insertInto("audiobook_editions")
      .values({
        identity_id: audiobookId,
        work_identity_id: workId,
        subtitle: null,
        language: null,
        abridged: null,
        publisher: null,
        publication_date: null,
        isbn: null,
        total_duration_seconds: null,
        expected_part_count: 1,
        quality_profile_id: null,
        monitored: 1,
        manual_locks: "[]",
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    const view = await unit("book", workId);
    const response = await retire("book", workId, view.revision);
    expect(response.json()).toMatchObject({ status: "review_required" });
    expect(response.json().reason).toMatch(/audiobook editions/);
    for (const file of files) expect(existsSync(file.filePath)).toBe(true);
    expect(await monitoredFlags(audiobookId, workId)).toEqual({ edition: 1, work: 1 });
  });

  it("library-wide listings are bounded pages with a cursor", async () => {
    await setPolicy("book", {});
    for (let i = 0; i < 3; i++) await seedBook();
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = cursor ? `?limit=2&cursor=${cursor}` : "?limit=2";
      const response = await call(adminCookie, "GET", `/representation-units/book${query}`);
      expect(response.statusCode, response.body).toBe(200);
      const body = response.json() as { units: RetentionUnitView[]; nextCursor: string | null };
      expect(body.units.length).toBeLessThanOrEqual(2);
      for (const entry of body.units) {
        expect(seen.has(entry.unitId)).toBe(false);
        seen.add(entry.unitId);
      }
      cursor = body.nextCursor;
      pages++;
    } while (cursor && pages < 50);
    expect(cursor).toBeNull();
    expect(seen.size).toBeGreaterThanOrEqual(3);
    expect(pages).toBeGreaterThan(1);
    const tooLarge = await call(adminCookie, "GET", "/representation-units/book?limit=1000");
    expect(tooLarge.statusCode).toBe(400);
  });

  it("hides units under the adult root from callers outside the privacy scope", async () => {
    await setPolicy("book", {});
    const { workId, files } = await seedBook();
    const original = runtime.workbench.roots.bind(runtime.workbench);
    runtime.workbench.roots = () => [
      ...original(),
      {
        id: "library:adult",
        path: path.dirname(files[0]!.filePath),
        kind: "library",
        domain: "adult",
        writable: true,
      } as ReturnType<typeof original>[number],
    ];
    try {
      const response = await call(adminCookie, "GET", `/representation-units/book?parentId=${workId}`);
      expect(response.json().units).toEqual([]);
      const hold = await call(adminCookie, "PUT", `/representation-units/book/${workId}/hold`, {
        mode: "protect",
      });
      expect(hold.statusCode).toBe(404);
      expect((await retire("book", workId, "a".repeat(64))).statusCode).toBe(404);
    } finally {
      runtime.workbench.roots = original;
    }
    for (const file of files) expect(existsSync(file.filePath)).toBe(true);
  });
});

describe("music rendition units (slot policy, one file per track)", () => {
  it("evaluates the slot lifecycle per rendition; an unrecorded file identity is never released", async () => {
    const album = await seedRendition({});
    const view = await unit("music-rendition", album.albumId);
    expect(view).toMatchObject({
      unitId: album.representationId,
      slotKey: "portable",
      slotLabel: "Portable",
      state: "actionable",
      actionable: true,
      retirement: "reviewed_deletion",
      fileCount: 2,
    });
    // ledger #279: retirement lifts the rendition hold only for files whose recorded identity is
    // the reviewed one; these fixture rows record no device/inode, so nothing is released
    const response = await retire("music-rendition", album.representationId, view.revision);
    expect(response.json()).toMatchObject({ status: "review_required" });
    expect(response.json().reason).toMatch(/rescan|review the slot again/);
    expect(
      await dbCtx.handle.db.selectFrom("music_representation_release_grants").select("id").execute()
    ).toEqual([]);
    for (const file of [...album.rendition, ...album.primary]) expect(existsSync(file.filePath)).toBe(true);
    const rows = await dbCtx.handle.db
      .selectFrom("music_representation_files")
      .select("file_asset_id")
      .where("representation_id", "=", album.representationId)
      .execute();
    expect(rows).toHaveLength(2);
    expect(await tombstones(`album:${album.albumId}`)).toEqual([]);
  });

  it("holds a whole rendition: protect, postpone and clear", async () => {
    const album = await seedRendition({ gracePeriodDays: 0 });
    const url = `/representation-units/music-rendition/${album.representationId}/hold`;
    expect((await call(adminCookie, "PUT", url, { mode: "protect" })).statusCode).toBe(200);
    expect((await unit("music-rendition", album.albumId)).state).toBe("protected");
    expect(
      (await call(adminCookie, "PUT", url, { mode: "postpone", until: new Date(Date.now() + DAY).toISOString() }))
        .statusCode
    ).toBe(200);
    expect((await unit("music-rendition", album.albumId)).state).toBe("postponed");
    expect((await call(adminCookie, "DELETE", url)).json()).toEqual({ cleared: true });
    expect((await unit("music-rendition", album.albumId)).state).toBe("actionable");
  });

  it("refuses a hold when the slot policy is keep", async () => {
    const album = await seedRendition({ mode: "keep" });
    expect((await unit("music-rendition", album.albumId)).state).toBe("keep");
    const response = await call(
      adminCookie,
      "PUT",
      `/representation-units/music-rendition/${album.representationId}/hold`,
      { mode: "protect" }
    );
    expect(response.statusCode).toBe(409);
  });

  it("fails closed when the slot keeps copies until watched (no listened evidence)", async () => {
    const album = await seedRendition({ requireWatched: true });
    const view = await unit("music-rendition", album.albumId);
    expect(view).toMatchObject({ state: "blocked", actionable: false });
    expect(view.reason).toMatch(/no watched or listened evidence/);
  });

  it("storage pressure narrows: offered only while every file's pool is under pressure", async () => {
    const album = await seedRendition({ requireStoragePressure: true });
    const db = dbCtx.handle.db;
    const live = (await loadRetentionUnit(db, runtime, "music-rendition", album.representationId))!;
    expect((await evaluateRetentionUnit(db, live, new Date(), async () => false)).state).toBe("blocked");
    let calls = 0;
    const partial = await evaluateRetentionUnit(db, live, new Date(), async () => ++calls === 1);
    expect(partial.actionable).toBe(false);
    const pressured = await evaluateRetentionUnit(db, live, new Date(), async () => true);
    expect(pressured.state).toBe("actionable");
    const outcome = await retireRetentionUnit(
      db,
      runtime,
      { domain: "music-rendition", unitId: album.representationId, expectedRevision: pressured.revision, createdBy: null },
      "test-pressure",
      { pressureAt: async () => false }
    );
    expect(outcome.status).toBe("review_required");
    for (const file of album.rendition) expect(existsSync(file.filePath)).toBe(true);
  });
});
