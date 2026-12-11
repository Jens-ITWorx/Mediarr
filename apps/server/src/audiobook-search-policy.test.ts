import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ErrorCode } from "@mediarr/contracts";
import { sql } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { loadAudiobookSearchPolicy } from "./services/audiobookSearchPolicy.js";
import { ensureDefaultPolicies, loadDefaultPolicy, loadPolicyById } from "./services/policy.js";

const audioPolicy = {
  version: 1,
  target: { version: 1, tier: "lossy", codec: "aac" },
  sizeBytes: { min: 100, max: 1_000_000 },
};

describe("Audiobook search policy snapshot [sqlite]", () => {
  let ctx: Awaited<ReturnType<typeof createSqliteTestDb>>;
  let profileId: string;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    await ensureDefaultPolicies(db);
    const source = await db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
    profileId = source.id;
    await db
      .updateTable("quality_profiles")
      .set({
        audio_policy: JSON.stringify(audioPolicy),
        created_at: "2000-01-01T00:00:00.000Z",
      })
      .where("id", "=", profileId)
      .execute();
  });
  afterEach(async () => ctx.cleanup());

  it("preserves the complete shared policy and adds audio only to the Audiobook loader", async () => {
    const db = ctx.handle.db;
    const now = "2000-01-01T00:00:00.000Z";
    await db
      .insertInto("custom_formats")
      .values({
        id: "audio-format",
        name: "Preferred narration",
        spec: JSON.stringify({
          conditions: [{ type: "title", patterns: ["unabridged"] }],
        }),
        media_domains: '["audiobook"]',
        trash_id: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    await db
      .updateTable("quality_profiles")
      .set({
        format_scores: '{"audio-format":25}',
        min_format_score: -5,
        cutoff_format_score: 50,
        size_limits: '{"DVD":{"unit":"GiB","maxGb":4}}',
      })
      .where("id", "=", profileId)
      .execute();
    const delay = await db.selectFrom("delay_profiles").selectAll().executeTakeFirstOrThrow();
    await db
      .insertInto("delay_profiles")
      .values({
        ...delay,
        id: "active-audio-delay",
        name: "Audio delay",
        preferred_protocol: "usenet",
        torrent_delay_minutes: 30,
        usenet_delay_minutes: 5,
        bypass_above_format_score: 75,
      })
      .execute();
    await db
      .insertInto("app_settings")
      .values({
        key: "delay.activeProfileId",
        value: "active-audio-delay",
        updated_at: now,
      })
      .execute();
    const legacy = await loadPolicyById(db, profileId);
    expect(await loadAudiobookSearchPolicy(db, profileId)).toEqual({ ...legacy, audioPolicy });
    expect(legacy.delay).toEqual({
      preferredProtocol: "usenet",
      torrentDelayMinutes: 30,
      usenetDelayMinutes: 5,
      bypassAboveFormatScore: 75,
    });
    expect(Object.hasOwn(legacy, "audioPolicy")).toBe(false);
    expect(Object.hasOwn(await loadDefaultPolicy(db), "audioPolicy")).toBe(false);
  });

  it("uses existing created_at ordering only for null and absent assignments", async () => {
    const db = ctx.handle.db;
    const source = await db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
    const otherAudio = { version: 1, target: { version: 1, tier: "lossless", codec: "flac" } };
    await db
      .insertInto("quality_profiles")
      .values({
        ...source,
        id: "explicit",
        name: "Explicit",
        audio_policy: JSON.stringify(otherAudio),
        created_at: "2001-01-01T00:00:00.000Z",
      })
      .execute();
    for (const assignment of [undefined, null])
      expect(await loadAudiobookSearchPolicy(db, assignment)).toEqual({
        ...(await loadDefaultPolicy(db)),
        audioPolicy,
      });
    expect(await loadAudiobookSearchPolicy(db, "explicit")).toMatchObject({
      profileId: "explicit",
      audioPolicy: otherAudio,
    });
  });

  it.each(["missing", ""])("never falls back for explicit missing profile %j", async (id) => {
    await expect(loadAudiobookSearchPolicy(ctx.handle.db, id)).rejects.toMatchObject({
      code: ErrorCode.NOT_FOUND,
      statusCode: 404,
    });
  });

  it.each([
    null,
    "null",
    "{}",
    "{broken",
    "[]",
    JSON.stringify({ ...audioPolicy, extra: true }),
    JSON.stringify({ ...audioPolicy, target: { version: 1, tier: "lossy", codec: "flac" } }),
  ])("refuses absent or malformed audio policy %j", async (raw) => {
    const db = ctx.handle.db;
    await db
      .updateTable("quality_profiles")
      .set({ audio_policy: raw })
      .where("id", "=", profileId)
      .execute();
    for (const assignment of [profileId, null])
      await expect(loadAudiobookSearchPolicy(db, assignment)).rejects.toMatchObject({
        code: ErrorCode.CONFLICT,
        statusCode: 409,
      });
    expect(Object.hasOwn(await loadPolicyById(db, profileId), "audioPolicy")).toBe(false);
  });

  it("bounds legacy audio JSON by UTF-8 bytes, including otherwise valid JSON", async () => {
    const db = ctx.handle.db;
    const raw = JSON.stringify(audioPolicy);
    await sql`pragma ignore_check_constraints = on`.execute(db);
    try {
      await db
        .updateTable("quality_profiles")
        .set({ audio_policy: raw.padEnd(4096, " ") })
        .where("id", "=", profileId)
        .execute();
      expect((await loadAudiobookSearchPolicy(db, profileId)).audioPolicy).toEqual(audioPolicy);
      await db
        .updateTable("quality_profiles")
        .set({ audio_policy: raw + "\u3000".repeat(1400) })
        .where("id", "=", profileId)
        .execute();
      await expect(loadAudiobookSearchPolicy(db, profileId)).rejects.toMatchObject({
        statusCode: 409,
      });
      await db
        .updateTable("quality_profiles")
        .set({ audio_policy: raw.padEnd(4097, " ") })
        .where("id", "=", profileId)
        .execute();
      await expect(loadAudiobookSearchPolicy(db, profileId)).rejects.toMatchObject({
        statusCode: 409,
      });
    } finally {
      await sql`pragma ignore_check_constraints = off`.execute(db);
    }
  });

  it.each([
    { format_scores: "{broken" },
    { format_scores: "[]" },
    { format_scores: '{"ghost":1}' },
    { format_scores: '{"ghost":"1"}' },
    { min_format_score: Number.POSITIVE_INFINITY },
    { cutoff_format_score: Number.NEGATIVE_INFINITY },
    { items: "null" },
    { items: '["not-a-quality"]' },
    { cutoff: "not-a-quality" },
    { quality_groups: "{}" },
    { size_limits: "[]" },
    { size_limits: '{"DVD":{"maxGb":-1}}' },
  ])("refuses corrupt shared profile fields %j", async (changes) => {
    const db = ctx.handle.db;
    await db.updateTable("quality_profiles").set(changes).where("id", "=", profileId).execute();
    await expect(loadAudiobookSearchPolicy(db, profileId)).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  it.each([
    { torrent_delay_minutes: -1 },
    { usenet_delay_minutes: Number.POSITIVE_INFINITY },
    { bypass_above_format_score: Number.POSITIVE_INFINITY },
  ])("refuses malformed shared delays %j", async (changes) => {
    const db = ctx.handle.db;
    await db.updateTable("delay_profiles").set(changes).execute();
    await expect(loadAudiobookSearchPolicy(db, profileId)).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  it("refuses a corrupt stored delay protocol", async () => {
    const db = ctx.handle.db;
    await sql`update delay_profiles set preferred_protocol = ${"invalid"}`.execute(db);
    await expect(loadAudiobookSearchPolicy(db, profileId)).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  it("refuses a missing active delay and an entirely absent default profile", async () => {
    const db = ctx.handle.db;
    await db
      .insertInto("app_settings")
      .values({
        key: "delay.activeProfileId",
        value: "missing",
        updated_at: "2000-01-01T00:00:00.000Z",
      })
      .execute();
    await expect(loadAudiobookSearchPolicy(db)).rejects.toMatchObject({ statusCode: 409 });
    await db.deleteFrom("quality_profiles").execute();
    await expect(loadAudiobookSearchPolicy(db)).rejects.toMatchObject({ statusCode: 409 });
  });

  it.each([
    { spec: "{broken", media_domains: null },
    { spec: '{"conditions":[{"type":"unsupported"}]}', media_domains: '["audiobook"]' },
    { spec: '{"conditions":[]}', media_domains: "{broken" },
    { spec: '{"conditions":[]}', media_domains: '"audiobook"' },
    { spec: '{"conditions":[]}', media_domains: "[1]" },
    { spec: '{"conditions":[]}', media_domains: '["unknown-domain"]' },
  ])("refuses malformed stored custom formats and domain scope %j", async (changes) => {
    const db = ctx.handle.db;
    await db
      .insertInto("custom_formats")
      .values({
        id: "bad-format",
        name: "Retained penalty",
        ...changes,
        trash_id: null,
        created_at: "2000-01-01T00:00:00.000Z",
        updated_at: "2000-01-01T00:00:00.000Z",
      })
      .execute();
    await expect(loadAudiobookSearchPolicy(db, profileId)).rejects.toMatchObject({
      statusCode: 409,
    });
  });

  it("uses the caller transaction including uncommitted audio, score and delay changes", async () => {
    const db = ctx.handle.db;
    const changedAudio = { ...audioPolicy, sizeBytes: { max: 12345 } };
    await expect(
      db.transaction().execute(async (trx) => {
        await trx
          .updateTable("quality_profiles")
          .set({ audio_policy: JSON.stringify(changedAudio), min_format_score: 123 })
          .where("id", "=", profileId)
          .execute();
        await trx.updateTable("delay_profiles").set({ torrent_delay_minutes: 17 }).execute();
        expect(await loadAudiobookSearchPolicy(trx, profileId)).toMatchObject({
          audioPolicy: changedAudio,
          minFormatScore: 123,
          delay: { torrentDelayMinutes: 17 },
        });
        throw new Error("roll back fixture");
      })
    ).rejects.toThrow("roll back fixture");
    expect(await loadAudiobookSearchPolicy(db, profileId)).toMatchObject({
      audioPolicy,
      minFormatScore: 0,
      delay: { torrentDelayMinutes: 0 },
    });
  });
});
