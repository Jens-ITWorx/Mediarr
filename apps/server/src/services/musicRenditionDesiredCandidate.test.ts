import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sql, type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  MusicRepository,
  PolicyRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  withMusicRepresentationWrite,
} from "@mediarr/domain";
import {
  captureMusicRenditionBinding,
  saveMusicRenditionDesiredAssignment,
  readMusicRenditionDesiredAssignment,
} from "@mediarr/soulseek";
import type { RegisteredRoot } from "@mediarr/storage";
import type { Runtime } from "./runtime.js";
import { reviewMusicRenditionDesiredCandidate } from "./musicRenditionDesiredCandidate.js";
import { assertMusicRenditionDesiredCatalogBounded } from "./musicRenditionDesiredCatalog.js";

const flac = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
const mp3 = { version: 1 as const, tier: "lossy" as const, codec: "mp3" };
describe.each(await testDialects())("Music desired candidate [$name]", ({ create, name }) => {
  let ctx: TestDbContext, db: Db, temp: string, rootId: string, profileId: string;
  let target: { albumIdentityId: string; editionId: string; representationId: string };
  let roots: RegisteredRoot[];
  const runtime = () =>
    ({ workbench: { roots: () => roots } }) as unknown as Pick<Runtime, "workbench">;
  const read = (selection: unknown = {}, connection = db) =>
    reviewMusicRenditionDesiredCandidate(connection, runtime(), target, selection);
  const slot = (key = "flac", root = rootId) => ({
    key,
    label: key,
    qualityProfileId: null,
    rootFolderId: root,
    clientTag: null,
    required: true,
    audioTarget: flac,
  });
  const profile = (key = "flac", domain = "music") =>
    new RepresentationProfileRepository(db).create({
      domain,
      name: randomUUID(),
      slots: [
        domain === "music"
          ? slot(key)
          : {
              key,
              label: key,
              qualityProfileId: null,
              rootFolderId: rootId,
              clientTag: null,
              required: true,
            },
      ],
    });
  const root = (location: string, domain = "music") =>
    new RootFolderRepository(db).create({
      domain,
      path: location,
      label: "Candidate root",
    });
  beforeEach(async () => {
    ctx = await create();
    db = ctx.handle.db;
    temp = await mkdtemp(path.join(tmpdir(), "mediarr-music-candidate-"));
    await mkdir(path.join(temp, "music"));
    roots = [
      {
        id: "library:music",
        kind: "library",
        domain: "music",
        path: path.join(temp, "music"),
        writable: true,
      },
    ];
    rootId = await root(path.join(temp, "music", "original"));
    profileId = await profile();
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Candidate artist" });
    const album = await music.addAlbum(artist, {
      title: "Candidate album",
      tracks: [{ disc: 1, track: 1, title: "One" }],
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
        slot_key: "flac",
        profile_id: profileId,
        root_folder_id: rootId,
        audio_target: JSON.stringify(flac),
        configuration_revision: "a".repeat(64),
        status: "prepared",
        created_at: new Date().toISOString(),
      })
      .execute();
  });
  afterEach(async () => {
    await ctx?.cleanup();
    if (temp) await rm(temp, { recursive: true, force: true });
  });

  it("retains current explicit wishes, previews future wishes, and preserves original material", async () => {
    const prepared = await captureMusicRenditionBinding(db, target);
    const beforeRows = await db.selectFrom("music_representations").selectAll().execute();
    const futureRoot = await root(path.join(temp, "music", "future"));
    const futureProfile = await profile();
    await new PolicyRepository(db).setFields(
      { scopeType: "library", scopeId: futureRoot },
      { minFormatTier: "lossy" }
    );
    const selected = { profileId: futureProfile, rootFolderId: futureRoot, audioTarget: mp3 };
    const preview = await read(selected);
    expect(preview).toMatchObject({
      assignment: selected,
      compatible: true,
      writable: true,
      reason: null,
    });
    const snapshot = await readMusicRenditionDesiredAssignment(db, target);
    await saveMusicRenditionDesiredAssignment(
      db,
      target,
      { expectedRevision: snapshot.revision, assignment: selected },
      async () => {}
    );
    expect((await read()).assignment).toEqual(selected);
    expect((await read({ audioTarget: flac })).assignment).toEqual({
      ...selected,
      audioTarget: flac,
    });
    expect(await captureMusicRenditionBinding(db, target)).toEqual(prepared);
    expect(await db.selectFrom("music_representations").selectAll().execute()).toEqual(beforeRows);
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    expect(
      await db.selectFrom("events").where("type", "like", "%desired%").selectAll().execute()
    ).toEqual([]);
    expect(JSON.stringify(preview)).not.toContain(temp.replaceAll("\\", "\\\\"));
    expect(Object.keys(preview).sort()).toEqual(
      [
        "version",
        "target",
        "snapshot",
        "assignment",
        "profile",
        "root",
        "quality",
        "compatible",
        "writable",
        "reason",
        "profileRevision",
        "rootRevision",
        "policyRevision",
        "revision",
      ].sort()
    );
    expect(JSON.stringify(preview)).not.toMatch(
      /slots|ignoredPeers|preferredPeers|realPath|absolutePath/
    );
  });

  it("requires an exact original slot key and existing Music profile/root", async () => {
    for (const id of [randomUUID(), await profile("other"), await profile("flac", "movie")])
      await expect(read({ profileId: id })).rejects.toMatchObject({ statusCode: 409 });
    for (const id of [randomUUID(), await root(path.join(temp, "movie"), "movie")])
      await expect(read({ rootFolderId: id })).rejects.toMatchObject({ statusCode: 409 });
  });

  it("rejects unknown, null, and explicitly undefined selections and invalid targets", async () => {
    for (const selection of [
      { extra: true },
      { profileId: null },
      { rootFolderId: undefined },
      { audioTarget: null },
    ])
      await expect(read(selection)).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      reviewMusicRenditionDesiredCandidate(db, runtime(), { ...target, extra: true })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("keeps representation policy precedence and denies incompatible goals readably", async () => {
    const candidateRoot = await root(path.join(temp, "music", "candidate"));
    const policy = new PolicyRepository(db);
    await policy.setFields(
      { scopeType: "library", scopeId: candidateRoot },
      { minFormatTier: "lossy" }
    );
    await policy.setFields(
      { scopeType: "representation", scopeId: target.representationId },
      { minFormatTier: "lossless", renditionTarget: flac }
    );
    const denied = await read({ rootFolderId: candidateRoot, audioTarget: mp3 });
    expect(denied).toMatchObject({
      compatible: false,
      writable: true,
      quality: { minFormatTier: { value: "lossless", source: "representation" } },
    });
    expect(denied.reason).toBeTruthy();
    expect((await read({ audioTarget: { version: 1, tier: "lossless" } })).compatible).toBe(false);
  });

  it("contains an actual child and denies read-only, outside and external-domain roots without leaking errors", async () => {
    await mkdir(path.join(temp, "music", "child"));
    const child = await root(path.join(temp, "music", "child"));
    expect((await read({ rootFolderId: child })).writable).toBe(true);
    roots[0]!.writable = false;
    const denied = await read({ rootFolderId: child });
    expect(denied).toMatchObject({ writable: false });
    expect(denied.reason).not.toContain(temp);
    roots[0]!.writable = true;
    const outside = await root(path.join(temp, "outside"));
    expect((await read({ rootFolderId: outside })).writable).toBe(false);
    roots.push({
      id: "library:movie",
      kind: "library",
      domain: "movie",
      path: path.join(temp, "music", "child"),
      writable: true,
    });
    expect((await read({ rootFolderId: child })).writable).toBe(false);
    roots = Array.from({ length: 65 }, (_, index) => ({ ...roots[0]!, id: `root:${index}` }));
    await expect(read()).rejects.toMatchObject({ statusCode: 409 });
  });

  it("accepts exact write admission and borrowed RR, refusing unadmitted PG RC", async () => {
    const expected = await read();
    await withMusicRepresentationWrite(
      db,
      {
        albumId: target.albumIdentityId,
        editionId: target.editionId,
        representationId: target.representationId,
      },
      async (trx) => {
        expect(await read({}, trx)).toEqual(expected);
        await expect(
          reviewMusicRenditionDesiredCandidate(trx, runtime(), {
            ...target,
            representationId: randomUUID(),
          })
        ).rejects.toMatchObject({ statusCode: name === "postgres" ? 409 : 404 });
      }
    );
    if (name === "postgres") {
      await db
        .transaction()
        .setIsolationLevel("repeatable read")
        .execute(async (trx) => expect(await read({}, trx)).toEqual(expected));
      await db
        .transaction()
        .setIsolationLevel("read committed")
        .execute(async (trx) => {
          await expect(read({}, trx)).rejects.toMatchObject({ statusCode: 409 });
        });
    }
  });

  it.each(["name", "slots", "path", "label"] as const)(
    "guards oversized %s before hydration",
    async (column) => {
      const futureProfile = await profile();
      const futureRoot = await root(path.join(temp, "music", "future"));
      const max = { name: 320, slots: 65536, path: 8192, label: 256 }[column];
      const table =
        column === "name" || column === "slots" ? "representation_profiles" : "root_folders";
      const id = table === "representation_profiles" ? futureProfile : futureRoot;
      await sql`update ${sql.table(table)} set ${sql.ref(column)} = ${"x".repeat(max + 1)} where id = ${id}`.execute(
        db
      );
      let hydrated = false;
      const guarded = db.withPlugin({
        transformQuery: ({ node }) => node,
        transformResult: async ({ result }) => {
          if (
            result.rows.some((row) => {
              const value = (row as Record<string, unknown>)[column];
              return typeof value === "string" && Buffer.byteLength(value) > max;
            })
          )
            hydrated = true;
          return result;
        },
      });
      await expect(
        read({ profileId: futureProfile, rootFolderId: futureRoot }, guarded)
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(hydrated).toBe(false);
    }
  );

  if (name === "sqlite")
    it.each(["name", "slots", "path", "label"] as const)(
      "rejects SQLite BLOB %s in the current selection before binding hydration",
      async (column) => {
        const table =
          column === "name" || column === "slots" ? "representation_profiles" : "root_folders";
        const id = table === "representation_profiles" ? profileId : rootId;
        await sql`update ${sql.table(table)} set ${sql.ref(column)} = cast('blob' as blob) where id = ${id}`.execute(
          db
        );
        let hydrated = false;
        const guarded = db.withPlugin({
          transformQuery: ({ node }) => node,
          transformResult: async ({ result }) => {
            if (
              result.rows.some((row) =>
                Object.values(row as object).some((v) => Buffer.isBuffer(v))
              )
            )
              hydrated = true;
            return result;
          },
        });
        await expect(read({}, guarded)).rejects.toMatchObject({ statusCode: 409 });
        expect(hydrated).toBe(false);
      }
    );

  it("changes digests on candidate root, profile, policy and topology drift", async () => {
    const futureRoot = await root(path.join(temp, "music", "future"));
    const futureProfile = await profile();
    const selection = { profileId: futureProfile, rootFolderId: futureRoot };
    const a = await read(selection);
    await db
      .updateTable("root_folders")
      .set({ path: path.join(temp, "music", "changed") })
      .where("id", "=", futureRoot)
      .execute();
    const b = await read(selection);
    expect(b.rootRevision).not.toBe(a.rootRevision);
    expect(b.revision).not.toBe(a.revision);
    await db
      .updateTable("representation_profiles")
      .set({ name: "Changed profile" })
      .where("id", "=", futureProfile)
      .execute();
    const c = await read(selection);
    expect(c.profileRevision).not.toBe(b.profileRevision);
    expect(c.revision).not.toBe(b.revision);
    await new PolicyRepository(db).setFields(
      { scopeType: "library", scopeId: futureRoot },
      { ignoredPeers: ["private-peer"] }
    );
    const d = await read(selection);
    expect(d.policyRevision).not.toBe(c.policyRevision);
    expect(d.revision).not.toBe(c.revision);
    expect(JSON.stringify(d)).not.toContain("private-peer");
    roots[0]!.writable = false;
    const e = await read(selection);
    expect(e.rootRevision).not.toBe(d.rootRevision);
    expect(e.revision).not.toBe(d.revision);
  });

  async function addAlias() {
    await db
      .insertInto("external_aliases")
      .values({
        id: randomUUID(),
        identity_id: target.albumIdentityId,
        provider: "synthetic",
        namespace: "album",
        value: randomUUID(),
        confidence: 1,
        verified_at: null,
        created_at: new Date().toISOString(),
      })
      .execute();
  }

  function observeCatalog() {
    let unsafeHydrated = false;
    let rawLegacyHydrated = false;
    const guarded = db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        for (const row of result.rows) {
          const cells = row as Record<string, unknown>;
          if (
            [
              "album_type",
              "sort_name",
              "disc_number",
              "confidence",
              "album_group_identity_id",
            ].some((key) => Object.hasOwn(cells, key))
          )
            rawLegacyHydrated = true;
          if (
            Object.values(cells).some(
              (value) =>
                Buffer.isBuffer(value) ||
                (typeof value === "string" && Buffer.byteLength(value) > 8192) ||
                (typeof value === "number" &&
                  (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER))
            )
          )
            unsafeHydrated = true;
        }
        return result;
      },
    });
    return {
      guarded,
      unsafeHydrated: () => unsafeHydrated,
      rawLegacyHydrated: () => rawLegacyHydrated,
    };
  }

  it("preserves bounded opaque provider IDs instead of requiring entity UUID lengths", async () => {
    await db
      .updateTable("album_editions")
      .set({ external_release_id: `provider:${"r".repeat(80)}` })
      .execute();
    await db
      .updateTable("tracks")
      .set({ recording_external_id: `provider:${"t".repeat(80)}` })
      .execute();
    expect(await read()).toMatchObject({ compatible: true, writable: true });
  });
  if (name === "sqlite")
    it("preserves finite fractional catalogue durations supported by the existing binding", async () => {
      await db.updateTable("tracks").set({ duration_seconds: 60.5 }).execute();
      expect(await read()).toMatchObject({ compatible: true, writable: true });
    });

  it.each([
    ["tracks", "title"],
    ["external_aliases", "value"],
    ["album_editions", "name"],
    ["artists", "sort_name"],
    ["album_groups", "title"],
  ] as const)("rejects huge %s.%s before legacy catalog hydration", async (table, column) => {
    await addAlias();
    await sql`update ${sql.table(table)} set ${sql.ref(column)} = ${"x".repeat(table === "external_aliases" ? 9000 : 2 * 1048576)}`.execute(
      db
    );
    const observed = observeCatalog();
    await expect(read({}, observed.guarded)).rejects.toMatchObject({ statusCode: 409 });
    expect(observed.unsafeHydrated()).toBe(false);
    expect(observed.rawLegacyHydrated()).toBe(false);
  });

  it.each([
    ["album_editions", "external_release_id"],
    ["tracks", "recording_external_id"],
  ] as const)("bounds external ID %s.%s before raw capture", async (table, column) => {
    await sql`update ${sql.table(table)} set ${sql.ref(column)} = ${"x".repeat(8193)}`.execute(db);
    const observed = observeCatalog();
    await expect(read({}, observed.guarded)).rejects.toMatchObject({ statusCode: 409 });
    expect(observed.rawLegacyHydrated()).toBe(false);
  });

  if (name === "sqlite")
    it.each([
      ["album_groups", "release_year"],
      ["album_editions", "is_default"],
      ["album_editions", "disc_count"],
      ["tracks", "disc_number"],
      ["tracks", "track_number"],
      ["tracks", "duration_seconds"],
      ["external_aliases", "confidence"],
    ] as const)("refuses BLOB numeric %s.%s before legacy hydration", async (table, column) => {
      await addAlias();
      await sql`update ${sql.table(table)} set ${sql.ref(column)} = cast('numeric' as blob)`.execute(
        db
      );
      const observed = observeCatalog();
      await expect(read({}, observed.guarded)).rejects.toMatchObject({ statusCode: 409 });
      expect(observed.unsafeHydrated()).toBe(false);
    });

  it("rejects non-finite and unsafe numeric catalog cells", async () => {
    await addAlias();
    for (const confidence of [
      Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      ...(name === "postgres" ? [NaN] : []),
    ]) {
      await db.updateTable("external_aliases").set({ confidence }).execute();
      const observed = observeCatalog();
      await expect(read({}, observed.guarded)).rejects.toMatchObject({ statusCode: 409 });
      expect(observed.unsafeHydrated()).toBe(false);
      expect(observed.rawLegacyHydrated()).toBe(false);
    }
  });

  it("shares one aggregate catalog budget even when every individual cell is bounded", async () => {
    const original = await db.selectFrom("tracks").selectAll().executeTakeFirstOrThrow();
    await db
      .insertInto("tracks")
      .values(
        Array.from({ length: 160 }, (_, index) => ({
          ...original,
          id: randomUUID(),
          track_number: index + 2,
          title: "x".repeat(7000),
        }))
      )
      .execute();
    let rawTracksHydrated = false;
    const guarded = db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (result.rows.some((row) => Object.hasOwn(row as object, "disc_number")))
          rawTracksHydrated = true;
        return result;
      },
    });
    await expect(read({}, guarded)).rejects.toMatchObject({ statusCode: 409 });
    expect(rawTracksHydrated).toBe(false);
  });

  it.each(["editions", "tracks", "aliases"] as const)(
    "refuses %s count overflow before raw capture",
    async (kind) => {
      if (kind === "editions") {
        const edition = await db.selectFrom("album_editions").selectAll().executeTakeFirstOrThrow();
        await db
          .insertInto("album_editions")
          .values(
            Array.from({ length: 64 }, () => ({ ...edition, id: randomUUID(), is_default: 0 }))
          )
          .execute();
      } else if (kind === "tracks") {
        const track = await db.selectFrom("tracks").selectAll().executeTakeFirstOrThrow();
        for (let offset = 0; offset < 10000; offset += 250)
          await db
            .insertInto("tracks")
            .values(
              Array.from({ length: 250 }, (_, index) => ({
                ...track,
                id: randomUUID(),
                track_number: offset + index + 2,
              }))
            )
            .execute();
      } else {
        await addAlias();
        const alias = await db.selectFrom("external_aliases").selectAll().executeTakeFirstOrThrow();
        await db
          .insertInto("external_aliases")
          .values(
            Array.from({ length: 256 }, () => ({
              ...alias,
              id: randomUUID(),
              namespace: randomUUID(),
              value: randomUUID(),
            }))
          )
          .execute();
      }
      await expect(read()).rejects.toMatchObject({ statusCode: 409 });
    }
  );

  it("preflights only canonical default tracks, permits nullable facts, and returns no raw evidence", async () => {
    const edition = await db.selectFrom("album_editions").selectAll().executeTakeFirstOrThrow();
    const alternativeId = randomUUID();
    await db
      .insertInto("album_editions")
      .values({
        ...edition,
        id: alternativeId,
        is_default: 0,
        name: null,
        external_release_id: null,
      })
      .execute();
    const track = await db.selectFrom("tracks").selectAll().executeTakeFirstOrThrow();
    await db
      .insertInto("tracks")
      .values({
        ...track,
        id: randomUUID(),
        album_edition_id: alternativeId,
        title: "x".repeat(2 * 1048576),
      })
      .execute();
    const observed = observeCatalog();
    expect(await read({}, observed.guarded)).toMatchObject({ compatible: true, writable: true });
    expect(observed.unsafeHydrated()).toBe(false);
    expect(await assertMusicRenditionDesiredCatalogBounded(db, target)).toBeUndefined();
    await expect(
      assertMusicRenditionDesiredCatalogBounded(db, { ...target, extra: true })
    ).rejects.toMatchObject({ statusCode: 400 });
    await db
      .updateTable("album_editions")
      .set({ is_default: 1 })
      .where("id", "=", alternativeId)
      .execute();
    await expect(read()).rejects.toMatchObject({ statusCode: 409 });
  });
});
