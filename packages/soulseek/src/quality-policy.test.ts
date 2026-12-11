import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MusicRepository, PolicyRepository } from "@mediarr/domain";
import { captureMusicImportBinding, type MusicImportBinding } from "./binding.js";
import { assertMusicQualityPolicy, readMusicQualityPolicy } from "./quality-policy.js";

let ctx: TestDbContext;
let binding: MusicImportBinding;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  const music = new MusicRepository(ctx.handle.db);
  const artist = await music.createArtist({ name: "Fixture artist" });
  const { albumId } = await music.addAlbum(artist, {
    title: "Fixture album",
    tracks: [{ disc: 1, track: 1, title: "Fixture track", durationSeconds: 60 }],
  });
  binding = await captureMusicImportBinding(ctx.handle.db, albumId);
});
afterEach(async () => ctx.cleanup());
const read = () => readMusicQualityPolicy(ctx.handle.db, binding);

describe("Music quality through canonical policy resolution", () => {
  it("captures explicit rendition targets without changing legacy evidence", async () => {
    const legacy = await read();
    expect(Object.hasOwn(legacy.policy, "renditionTarget")).toBe(false);
    expect(Object.hasOwn(legacy.provenance, "renditionTarget")).toBe(false);
    const renditionTarget = { version: 1, tier: "lossy", codec: "mp3" };
    const repo = new PolicyRepository(ctx.handle.db);
    await repo.setFields({ scopeType: "domain", scopeId: "music" }, { minFormatTier: "lossy", renditionTarget });
    const current = await read();
    expect(current.policy).toMatchObject({ renditionTarget });
    expect(current.provenance.renditionTarget).toMatchObject({ scopeType: "domain", scopeId: "music" });
    await expect(assertMusicQualityPolicy(ctx.handle.db, binding, legacy)).rejects.toThrow(/changed/);
    await expect(assertMusicQualityPolicy(ctx.handle.db, binding, current)).resolves.toBeUndefined();
    await repo.resetField({ scopeType: "domain", scopeId: "music" }, "renditionTarget");
    expect(Object.hasOwn((await read()).policy, "renditionTarget")).toBe(false);
  });

  it("refuses exact lossy goals under a lossless minimum and malformed targets", async () => {
    const repo = new PolicyRepository(ctx.handle.db);
    for (const renditionTarget of [{ version: 1, tier: "lossy" }, { version: 1, tier: "lossless", codec: "wav" }]) {
      await repo.setFields({ scopeType: "domain", scopeId: "music" }, { renditionTarget });
      await expect(read()).rejects.toThrow(/quality policy|target/i);
    }
  });
  it("uses conservative defaults only for absent fields", async () => {
    const result = await read();
    expect(result.policy).toEqual({
      requireComplete: true,
      minFormatTier: "lossless",
      ignoredPeers: [],
      preferredPeers: [],
    });
    expect(result.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(result.provenance.minFormatTier).toEqual({ scopeType: "default", scopeId: null });
    await expect(assertMusicQualityPolicy(ctx.handle.db, binding, result)).resolves.toBeUndefined();
  });

  it("inherits global/domain/album/edition through the shared resolver and resets", async () => {
    const repo = new PolicyRepository(ctx.handle.db);
    await repo.setFields({ scopeType: "global", scopeId: null }, { minFormatTier: "lossy" });
    await repo.setFields({ scopeType: "domain", scopeId: "music" }, { requireComplete: false });
    await repo.setFields(
      { scopeType: "entity", scopeId: binding.albumIdentityId },
      { minFormatTier: "lossless" }
    );
    await repo.setFields(
      { scopeType: "edition", scopeId: binding.editionId },
      { minFormatTier: "lossy" }
    );
    expect((await read()).policy).toMatchObject({ minFormatTier: "lossy", requireComplete: false });
    expect((await read()).provenance.minFormatTier.scopeType).toBe("edition");
    await repo.resetField({ scopeType: "edition", scopeId: binding.editionId }, "minFormatTier");
    expect((await read()).policy.minFormatTier).toBe("lossless");
  });

  it.each([
    { minFormatTier: null },
    { minFormatTier: "invalid" },
    { requireComplete: "true" },
    { ignoredPeers: [1] },
    { preferredPeers: ["x".repeat(257)] },
    { ignoredPeers: Array.from({ length: 129 }, (_, i) => String(i)) },
  ])(
    "rejects invalid typed values rather than replacing them with defaults: %j",
    async (fields) => {
      await new PolicyRepository(ctx.handle.db).setFields(
        { scopeType: "domain", scopeId: "music" },
        fields
      );
      await expect(read()).rejects.toThrow(/quality policy/i);
    }
  );

  it("captures condition context and refuses stale enable/reset/create evidence", async () => {
    const before = await read();
    const repo = new PolicyRepository(ctx.handle.db);
    await repo.setFields(
      { scopeType: "entity", scopeId: binding.albumIdentityId },
      { requireComplete: false }
    );
    await expect(assertMusicQualityPolicy(ctx.handle.db, binding, before)).rejects.toThrow(
      /changed/i
    );
    const enabled = await read();
    await repo.setEnabled({ scopeType: "entity", scopeId: binding.albumIdentityId }, false);
    await expect(assertMusicQualityPolicy(ctx.handle.db, binding, enabled)).rejects.toThrow(
      /changed/i
    );
    expect((await read()).policy.requireComplete).toBe(true);
  });

  it.each(["{", "null", "[]", JSON.stringify({ unrelated: "x".repeat(65_536) })])(
    "refuses malformed or oversized raw policy documents",
    async (fields) => {
      const id = await new PolicyRepository(ctx.handle.db).setFields(
        { scopeType: "domain", scopeId: "music" },
        {}
      );
      await ctx.handle.db
        .updateTable("policy_assignments")
        .set({ fields })
        .where("id", "=", id)
        .execute();
      await expect(read()).rejects.toThrow(/quality policy/i);
    }
  );

  it("validates current policy before applying explicit request overrides", async () => {
    await new PolicyRepository(ctx.handle.db).setFields(
      { scopeType: "domain", scopeId: "music" },
      { minFormatTier: null }
    );
    await expect(
      readMusicQualityPolicy(ctx.handle.db, binding, { minFormatTier: "lossy" })
    ).rejects.toThrow(/quality policy/i);
  });

  it("rejects reserved object keys instead of reading prototype-derived quality fields", async () => {
    const id = await new PolicyRepository(ctx.handle.db).setFields(
      { scopeType: "domain", scopeId: "music" },
      {}
    );
    await ctx.handle.db
      .updateTable("policy_assignments")
      .set({ fields: '{"__proto__":{"requireComplete":false}}' })
      .where("id", "=", id)
      .execute();
    await expect(read()).rejects.toThrow(/quality policy/i);
  });

  it("rejects tampered or unbound saved evidence", async () => {
    const evidence = await read();
    await expect(
      assertMusicQualityPolicy(ctx.handle.db, binding, {
        ...evidence,
        policy: { ...evidence.policy, requireComplete: false },
      })
    ).rejects.toThrow(/changed/i);
    await expect(assertMusicQualityPolicy(ctx.handle.db, binding, null)).rejects.toThrow(
      /quality policy/i
    );
  });
});
