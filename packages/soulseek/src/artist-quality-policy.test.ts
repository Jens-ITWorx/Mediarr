import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { MusicRepository, PolicyRepository } from "@mediarr/domain";
import { captureMusicImportBinding, type MusicImportBinding } from "./binding.js";
import {
  readMusicQualityPolicy,
  readMusicArtistQualityPolicy,
  assertMusicQualityPolicy,
  MusicQualityPolicyError,
} from "./quality-policy.js";

describe.each(await testDialects())("Music artist quality inheritance [$name]", ({ create }) => {
  let ctx: TestDbContext;
  let artistId: string;
  let otherArtistId: string;
  let binding: MusicImportBinding;
  let otherBinding: MusicImportBinding;
  beforeEach(async () => {
    ctx = await create();
    const music = new MusicRepository(ctx.handle.db);
    artistId = await music.createArtist({ name: "Scoped artist" });
    otherArtistId = await music.createArtist({ name: "Unrelated artist" });
    for (const id of [artistId, otherArtistId]) {
      const album = await music.addAlbum(id, {
        title: "Quality fixture",
        tracks: [{ disc: 1, track: 1, title: "Recording" }],
      });
      const captured = await captureMusicImportBinding(ctx.handle.db, album.albumId);
      if (id === artistId) binding = captured;
      else otherBinding = captured;
    }
  });
  afterEach(async () => ctx.cleanup());

  it("inherits an artist source policy only for albums owned by that artist", async () => {
    await new PolicyRepository(ctx.handle.db).setFields(
      { scopeType: "source", scopeId: `artist:${artistId}` },
      { requireComplete: false, minFormatTier: "lossy" }
    );
    expect((await readMusicQualityPolicy(ctx.handle.db, otherBinding)).policy).toMatchObject({
      requireComplete: true,
      minFormatTier: "lossless",
    });
    expect((await readMusicQualityPolicy(ctx.handle.db, binding)).policy).toMatchObject({
      requireComplete: false,
      minFormatTier: "lossy",
    });
  });
  it("invalidates saved acquisition evidence when artist quality changes", async () => {
    const saved = await readMusicQualityPolicy(ctx.handle.db, binding);
    await new PolicyRepository(ctx.handle.db).setFields(
      { scopeType: "source", scopeId: `artist:${artistId}` },
      { requireComplete: false }
    );
    await expect(assertMusicQualityPolicy(ctx.handle.db, binding, saved)).rejects.toThrow(
      /changed/
    );
  });
  it("rechecks current album ownership instead of trusting a historical parent", async () => {
    const saved = await readMusicQualityPolicy(ctx.handle.db, binding);
    await ctx.handle.db
      .updateTable("album_groups")
      .set({ artist_identity_id: otherArtistId })
      .where("identity_id", "=", binding.albumIdentityId)
      .execute();
    await expect(assertMusicQualityPolicy(ctx.handle.db, binding, saved)).rejects.toThrow(
      /changed/
    );
    expect((await readMusicQualityPolicy(ctx.handle.db, binding)).descriptor.sourceId).toBe(
      `artist:${otherArtistId}`
    );
  });

  it("reads artist defaults without albums and excludes another artist's entity/edition scopes", async () => {
    const db = ctx.handle.db;
    const emptyArtist = await new MusicRepository(db).createArtist({ name: "No albums" });
    const repo = new PolicyRepository(db);
    await repo.setFields({ scopeType: "global", scopeId: null }, { requireComplete: false });
    await repo.setFields({ scopeType: "domain", scopeId: "music" }, { minFormatTier: "lossy" });
    await repo.setFields(
      { scopeType: "source", scopeId: `artist:${emptyArtist}` },
      { minFormatTier: "lossless" }
    );
    await repo.setFields(
      { scopeType: "entity", scopeId: binding.albumIdentityId },
      { requireComplete: true }
    );
    const result = await readMusicArtistQualityPolicy(db, emptyArtist);
    expect(result.descriptor).toEqual({ domain: "music", sourceId: `artist:${emptyArtist}` });
    expect(result.version).toBe(1);
    expect(result.context).toEqual({ year: null });
    expect(result.overrides).toEqual({});
    expect(result.policy).toMatchObject({ requireComplete: false, minFormatTier: "lossless" });
    expect(result.provenance.minFormatTier).toMatchObject({
      scopeType: "source",
      scopeId: `artist:${emptyArtist}`,
      version: 1,
    });
    expect(
      await db
        .selectFrom("album_groups")
        .select("identity_id")
        .where("artist_identity_id", "=", emptyArtist)
        .execute()
    ).toEqual([]);
  });

  it("preserves global/domain/artist/album/edition/request precedence and reset", async () => {
    const db = ctx.handle.db,
      repo = new PolicyRepository(db);
    const artist = { scopeType: "source" as const, scopeId: `artist:${artistId}` };
    const album = { scopeType: "entity" as const, scopeId: binding.albumIdentityId };
    const edition = { scopeType: "edition" as const, scopeId: binding.editionId };
    await repo.setFields({ scopeType: "global", scopeId: null }, { minFormatTier: "lossless" });
    await repo.setFields({ scopeType: "domain", scopeId: "music" }, { minFormatTier: "lossy" });
    await repo.setFields(artist, { minFormatTier: "lossless", ignoredPeers: ["ignored-fixture"] });
    await repo.setFields(album, { minFormatTier: "lossy" });
    await repo.setFields(edition, { minFormatTier: "lossless" });
    const read = () => readMusicQualityPolicy(db, binding);
    expect((await read()).provenance.minFormatTier.scopeType).toBe("edition");
    expect(
      (await readMusicQualityPolicy(db, binding, { minFormatTier: "lossy" })).provenance
        .minFormatTier.scopeType
    ).toBe("request");
    await repo.resetField(edition, "minFormatTier");
    expect((await read()).provenance.minFormatTier.scopeType).toBe("entity");
    await repo.resetField(album, "minFormatTier");
    expect((await read()).provenance.minFormatTier).toMatchObject(artist);
    expect((await read()).policy.ignoredPeers).toEqual(["ignored-fixture"]);
    await repo.resetField(artist, "minFormatTier");
    expect((await read()).provenance.minFormatTier.scopeType).toBe("domain");
  });

  it("hashes absent and disabled artist assignments even when effective values stay unchanged", async () => {
    const db = ctx.handle.db,
      repo = new PolicyRepository(db);
    const node = { scopeType: "source" as const, scopeId: `artist:${artistId}` };
    const absent = await readMusicQualityPolicy(db, binding);
    await repo.setFields(node, {});
    const empty = await readMusicQualityPolicy(db, binding);
    expect(empty.policy).toEqual(absent.policy);
    expect(empty.revision).not.toBe(absent.revision);
    await repo.setEnabled(node, false);
    const disabled = await readMusicQualityPolicy(db, binding);
    expect(disabled.policy).toEqual(empty.policy);
    expect(disabled.revision).not.toBe(empty.revision);
    await expect(assertMusicQualityPolicy(db, binding, empty)).rejects.toThrow(/changed/);
  });

  it("keeps artist condition evaluation in the canonical resolver with null-year artist context", async () => {
    const db = ctx.handle.db;
    await new PolicyRepository(db).setFields(
      { scopeType: "source", scopeId: `artist:${artistId}` },
      { minFormatTier: "lossy" },
      { conditions: [{ path: "year", op: "gte", value: 2000 }] }
    );
    expect((await readMusicArtistQualityPolicy(db, artistId)).policy.minFormatTier).toBe(
      "lossless"
    );
    expect(
      (await readMusicQualityPolicy(db, { ...binding, releaseYear: 2020 })).policy.minFormatTier
    ).toBe("lossy");
  });

  it("reuses caller transactions including an uncommitted artist and policy, without leaking writes", async () => {
    const db = ctx.handle.db;
    let created = "";
    await expect(
      db.transaction().execute(async (trx) => {
        created = await new MusicRepository(trx).createArtist({ name: "Uncommitted artist" });
        await new PolicyRepository(trx).setFields(
          { scopeType: "source", scopeId: `artist:${created}` },
          { requireComplete: false }
        );
        expect((await readMusicArtistQualityPolicy(trx, created)).policy.requireComplete).toBe(
          false
        );
        expect((await readMusicQualityPolicy(trx, binding)).descriptor.sourceId).toBe(
          `artist:${artistId}`
        );
        throw new Error("fixture rollback");
      })
    ).rejects.toThrow("fixture rollback");
    await expect(readMusicArtistQualityPolicy(db, created)).rejects.toBeInstanceOf(
      MusicQualityPolicyError
    );
    expect(
      await db
        .selectFrom("policy_assignments")
        .select("id")
        .where("scope_id", "=", `artist:${created}`)
        .execute()
    ).toEqual([]);
  });

  it.each(["", "artist:not-an-id", "x".repeat(4097), "00000000-0000-4000-8000-000000000099"])(
    "refuses malformed or missing artist %s",
    async (id) => {
      await expect(readMusicArtistQualityPolicy(ctx.handle.db, id)).rejects.toBeInstanceOf(
        MusicQualityPolicyError
      );
    }
  );

  it("rejects missing albums and editions belonging to a different album", async () => {
    for (const invalid of [
      { ...binding, albumIdentityId: randomUUID() },
      { ...binding, editionId: randomUUID() },
      { ...binding, editionId: otherBinding.editionId },
    ])
      await expect(readMusicQualityPolicy(ctx.handle.db, invalid)).rejects.toBeInstanceOf(
        MusicQualityPolicyError
      );
    await expect(
      readMusicQualityPolicy(ctx.handle.db, { ...binding, albumIdentityId: "not-an-id" })
    ).rejects.toBeInstanceOf(MusicQualityPolicyError);
  });

  it("requires an actual artists row and refuses a removed parent", async () => {
    const db = ctx.handle.db;
    await expect(readMusicArtistQualityPolicy(db, binding.albumIdentityId)).rejects.toBeInstanceOf(
      MusicQualityPolicyError
    );
    await db.deleteFrom("artists").where("identity_id", "=", artistId).execute();
    await expect(readMusicArtistQualityPolicy(db, artistId)).rejects.toBeInstanceOf(
      MusicQualityPolicyError
    );
    await expect(readMusicQualityPolicy(db, binding)).rejects.toBeInstanceOf(
      MusicQualityPolicyError
    );
  });

  it("rejects an oversized stored parent identity before it crosses the driver", async () => {
    const db = ctx.handle.db;
    const oversized = "x".repeat(10000);
    const identity = await db
      .selectFrom("media_identities")
      .selectAll()
      .where("id", "=", artistId)
      .executeTakeFirstOrThrow();
    const artist = await db
      .selectFrom("artists")
      .selectAll()
      .where("identity_id", "=", artistId)
      .executeTakeFirstOrThrow();
    await db
      .insertInto("media_identities")
      .values({ ...identity, id: oversized })
      .execute();
    await db
      .insertInto("artists")
      .values({ ...artist, identity_id: oversized })
      .execute();
    await db
      .updateTable("album_groups")
      .set({ artist_identity_id: oversized })
      .where("identity_id", "=", binding.albumIdentityId)
      .execute();
    const rows: unknown[] = [];
    const observed = db.withPlugin({
      transformQuery: ({ node }) => node,
      async transformResult({ result }) {
        rows.push(...result.rows);
        return result;
      },
    });
    await expect(readMusicQualityPolicy(observed, binding)).rejects.toBeInstanceOf(
      MusicQualityPolicyError
    );
    expect(JSON.stringify(rows).includes(oversized)).toBe(false);
  });

  it.each(["fields", "conditions"] as const)(
    "does not hydrate oversized artist %s, including multibyte evidence",
    async (column) => {
      const db = ctx.handle.db;
      const assignmentId = await new PolicyRepository(db).setFields(
        { scopeType: "source", scopeId: `artist:${artistId}` },
        {}
      );
      const oversized = JSON.stringify({
        private: "\u20ac".repeat(column === "fields" ? 22000 : 2800),
      });
      await db
        .updateTable("policy_assignments")
        .set({ [column]: oversized })
        .where("id", "=", assignmentId)
        .execute();
      const hydrated: unknown[] = [];
      const observed = db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          hydrated.push(...result.rows);
          return result;
        },
      });
      await expect(readMusicArtistQualityPolicy(observed, artistId)).rejects.toBeInstanceOf(
        MusicQualityPolicyError
      );
      await expect(readMusicQualityPolicy(observed, binding)).rejects.toBeInstanceOf(
        MusicQualityPolicyError
      );
      expect(JSON.stringify(hydrated)).not.toContain(oversized.slice(20, 100));
      expect(hydrated).toContainEqual(
        expect.objectContaining({ id: assignmentId, bounded: 0, [column]: null })
      );
    }
  );

  it.each([
    { fields: "{" },
    { fields: "null" },
    { fields: "[]" },
    { fields: '{"minFormatTier":"invalid"}' },
    { fields: '{"requireComplete":null}' },
    { conditions: "{" },
    { conditions: "null" },
    { conditions: '[{"path":"year","op":"invalid"}]' },
  ])("refuses malformed artist policy rather than silently inheriting: %j", async (change) => {
    const db = ctx.handle.db;
    const id = await new PolicyRepository(db).setFields(
      { scopeType: "source", scopeId: `artist:${artistId}` },
      {}
    );
    await db.updateTable("policy_assignments").set(change).where("id", "=", id).execute();
    await expect(readMusicArtistQualityPolicy(db, artistId)).rejects.toBeInstanceOf(
      MusicQualityPolicyError
    );
    await expect(readMusicQualityPolicy(db, binding)).rejects.toBeInstanceOf(
      MusicQualityPolicyError
    );
  });

  it("holds legacy version-1 evidence without rewriting or upgrading its descriptor", async () => {
    const saved = await readMusicQualityPolicy(ctx.handle.db, binding);
    const legacy = structuredClone(saved);
    delete legacy.descriptor.sourceId;
    const before = JSON.stringify(legacy);
    await expect(assertMusicQualityPolicy(ctx.handle.db, binding, legacy)).rejects.toThrow(
      /changed/
    );
    expect(JSON.stringify(legacy)).toBe(before);
    expect(legacy.version).toBe(1);
  });
});
