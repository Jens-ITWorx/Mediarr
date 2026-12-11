import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { loadConfig, SecretBox } from "@mediarr/config";
import { nowIso, sql } from "@mediarr/database";
import { RepresentationProfileRepository } from "@mediarr/domain";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ConfigStudio } from "@mediarr/release-engine";
import { applyPlan, type MigrationPlan } from "@mediarr/migration";
import {
  beginConfigRestorePoint,
  beginMigrationConfigRestorePoint,
  listConfigRestorePoints,
  previewConfigRestorePoint,
  restoreConfigPoint,
  SEALED_CONFIG_RESTORE_KIND,
} from "./services/configRestorePoints.js";
import { SecretsKeyService } from "./services/secretsKey.js";
import { createRuntime } from "./services/runtime.js";
import { buildApp } from "./app.js";

const contexts: TestDbContext[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.cleanup();
});
async function fixture() {
  const ctx = await createSqliteTestDb();
  contexts.push(ctx);
  return ctx.handle.db;
}
const authorize = async () => {};
async function defaultProfile(db: Awaited<ReturnType<typeof fixture>>) {
  const id = await profile(db);
  await db
    .updateTable("quality_profiles")
    .set({ created_at: "2000-01-01T00:00:00.000Z" })
    .where("id", "=", id)
    .execute();
  return id;
}
async function profile(
  db: Awaited<ReturnType<typeof fixture>>,
  scores: Record<string, number> = {}
) {
  const id = randomUUID(),
    at = nowIso();
  await db
    .insertInto("quality_profiles")
    .values({
      id,
      name: id,
      items: '["WEBDL-1080p"]',
      quality_groups: null,
      audio_policy: null,
      cutoff: "WEBDL-1080p",
      upgrades_allowed: 1,
      min_format_score: 0,
      cutoff_format_score: null,
      format_scores: JSON.stringify(scores),
      size_limits: "{}",
      created_at: at,
      updated_at: at,
    })
    .execute();
  return id;
}

it("FE084 restores exact changed configuration with monotone revisions, preserves unrelated edits, and refuses later touched/dependency drift", async () => {
  const db = await fixture(),
    formatId = randomUUID(),
    at = nowIso();
  await db
    .insertInto("custom_formats")
    .values({
      id: formatId,
      name: "Format",
      spec: '{"conditions":[]}',
      media_domains: null,
      trash_id: null,
      created_at: at,
      updated_at: at,
    })
    .execute();
  const id = await profile(db, { [formatId]: 10 });
  const point = await db.transaction().execute(async (trx) => {
    const finish = await beginConfigRestorePoint(trx, {
      operation: "policy.profile.update",
      selection: [{ table: "quality_profiles", ids: [id] }],
    });
    await trx
      .updateTable("quality_profiles")
      .set({ cutoff_format_score: 100, updated_at: "2090-01-01T00:00:00.000Z" })
      .where("id", "=", id)
      .execute();
    return (await finish())!;
  });
  const preview = await previewConfigRestorePoint(db, point);
  expect(preview.restorable).toBe(true);
  await db
    .insertInto("app_settings")
    .values({ key: "unrelated.setting", value: "keep", updated_at: at })
    .execute();
  await db
    .updateTable("custom_formats")
    .set({ spec: '{"conditions":[{"type":"language","languages":["nl"]}]}' })
    .where("id", "=", formatId)
    .execute();
  expect((await previewConfigRestorePoint(db, point)).reason).toBe("dependency-changed");
  await expect(restoreConfigPoint(db, point, preview.revision, authorize)).rejects.toThrow(
    "dependency-changed"
  );
  await db
    .updateTable("custom_formats")
    .set({ spec: '{"conditions":[]}' })
    .where("id", "=", formatId)
    .execute();
  await restoreConfigPoint(db, point, preview.revision, authorize);
  const restored = await db
    .selectFrom("quality_profiles")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  expect(restored.cutoff_format_score).toBeNull();
  expect(restored.updated_at > "2090-01-01T00:00:00.000Z").toBe(true);
  expect(
    (
      await db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", "unrelated.setting")
        .executeTakeFirstOrThrow()
    ).value
  ).toBe("keep");
  expect((await previewConfigRestorePoint(db, point)).reason).toBe("configuration-changed");
  expect((await listConfigRestorePoints(db)).points).toHaveLength(2);
});

it("FE084 seals actual old connection secrets, survives verified key rotation, and never exposes values in metadata/preview", async () => {
  const db = await fixture(),
    oldBox = new SecretBox("restore-old-master-key-32-characters"),
    newKey = "restore-new-master-key-32-characters",
    id = randomUUID(),
    at = nowIso();
  await db
    .insertInto("indexers")
    .values({
      id,
      name: "Private indexer",
      protocol: "torznab",
      enabled: 1,
      priority: 1,
      url: "http://fixture.invalid",
      api_key: oldBox.encrypt("old-credential"),
      categories: "[]",
      definition_id: null,
      settings: JSON.stringify({ cookie: oldBox.encrypt("old-cookie"), externalMode: true }),
      request_delay_ms: null,
      rate_limit_per_hour: null,
      query_limit_per_day: null,
      grab_limit_per_day: null,
      minimum_seeders: null,
      seed_ratio: null,
      seed_time_minutes: null,
      pack_seed_time_minutes: null,
      proxy: null,
      created_at: at,
      updated_at: at,
    })
    .execute();
  const point = await db.transaction().execute(async (trx) => {
    const finish = await beginConfigRestorePoint(trx, {
      operation: "migration.apply",
      selection: [{ table: "indexers", ids: [id] }],
      cipher: oldBox,
    });
    await trx
      .updateTable("indexers")
      .set({
        api_key: oldBox.encrypt("new-credential"),
        url: "https://new.example.invalid/private-token?api_key=never-expose",
        updated_at: new Date(Date.now() + 1).toISOString(),
      })
      .where("id", "=", id)
      .execute();
    return (await finish())!;
  });
  const stored = await db
    .selectFrom("config_docs")
    .selectAll()
    .where("id", "=", point)
    .executeTakeFirstOrThrow();
  expect(stored.kind).toBe(SEALED_CONFIG_RESTORE_KIND);
  expect(stored.content).toMatch(/^enc:v1:/);
  expect(stored.content).not.toContain("old-credential");
  await expect(previewConfigRestorePoint(db, point, new SecretBox(newKey))).rejects.toThrow(
    "cannot be decrypted"
  );
  const preview = await previewConfigRestorePoint(db, point, oldBox);
  expect(preview.restorable).toBe(true);
  expect(JSON.stringify(preview)).not.toContain("credential");
  expect(JSON.stringify(preview)).not.toContain("old-cookie");
  expect(JSON.stringify(preview)).not.toContain("private-token");
  expect(JSON.stringify(preview)).not.toContain("never-expose");
  expect(preview.changes[0]!.values.find((value) => value.field === "api_key")).toMatchObject({
    current: { state: "redacted", present: true },
    target: { state: "redacted", present: true },
  });
  expect(preview.changes[0]!.values.find((value) => value.field === "url")).toMatchObject({
    current: { state: "value", value: "https://new.example.invalid", truncated: true },
  });
  const rotating = new SecretBox(newKey, ["restore-old-master-key-32-characters"]);
  await new SecretsKeyService(db, rotating).rotate();
  const onlyNew = new SecretBox(newKey);
  expect((await new SecretsKeyService(db, onlyNew).validate()).state).toBe("ok");
  const afterRotation = await previewConfigRestorePoint(db, point, onlyNew);
  expect(afterRotation.revision).toBe(preview.revision);
  expect(afterRotation.restorable).toBe(true);
  await restoreConfigPoint(db, point, preview.revision, authorize, onlyNew);
  const restored = await db
    .selectFrom("indexers")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
  expect(onlyNew.decrypt(restored.api_key!)).toBe("old-credential");
  expect(onlyNew.decryptFields(JSON.parse(restored.settings)).cookie).toBe("old-cookie");
});

it("FE084 capture failure rolls the owning mutation back and bounds retained restore history", async () => {
  const db = await fixture(),
    key = "naming.movieFile",
    at = nowIso();
  await db.insertInto("app_settings").values({ key, value: "Before", updated_at: at }).execute();
  await expect(
    db.transaction().execute(async (trx) => {
      const finish = await beginConfigRestorePoint(trx, {
        operation: "naming.template.update",
        selection: [{ table: "app_settings", ids: [key] }],
      });
      await trx
        .updateTable("app_settings")
        .set({ value: "x".repeat(4 * 1024 ** 2) })
        .where("key", "=", key)
        .execute();
      await finish();
    })
  ).rejects.toThrow("4 MiB");
  expect(
    (
      await db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", key)
        .executeTakeFirstOrThrow()
    ).value
  ).toBe("Before");
  expect((await listConfigRestorePoints(db)).points).toHaveLength(0);
  for (let i = 0; i < 34; i++)
    await db.transaction().execute(async (trx) => {
      const finish = await beginConfigRestorePoint(trx, {
        operation: "naming.template.update",
        selection: [{ table: "app_settings", ids: [key] }],
      });
      await trx
        .updateTable("app_settings")
        .set({ value: String(i) })
        .where("key", "=", key)
        .execute();
      await finish();
    });
  const points = (await listConfigRestorePoints(db)).points;
  expect(points).toHaveLength(32);
  expect(points[0]!.version).toBe(34);
});

it("FE084 captures existing ConfigStudio writes atomically and refuses new profile dependencies", async () => {
  const db = await fixture(),
    studio = new ConfigStudio(db, (trx) =>
      beginConfigRestorePoint(trx, {
        operation: "policy.formats.update",
        selection: [{ table: "custom_formats", all: true }],
      })
    );
  await studio.apply(
    [{ name: "Dutch", spec: { conditions: [{ type: "language", languages: ["nl"] }] } }],
    { source: "manual" }
  );
  const format = await db.selectFrom("custom_formats").selectAll().executeTakeFirstOrThrow();
  await studio.apply(
    [{ name: "Dutch", spec: { conditions: [{ type: "language", languages: ["en"] }] } }],
    { source: "manual" }
  );
  const point = (await listConfigRestorePoints(db)).points[0]!;
  expect((await previewConfigRestorePoint(db, point.id)).restorable).toBe(true);
  await profile(db, { [format.id]: 100 });
  expect((await previewConfigRestorePoint(db, point.id)).reason).toBe("dependency-changed");
  expect((await studio.history()).map((row) => row.version)).toEqual([2, 1]);
});

it("FE084 uses migration's real write transaction and retains honest created-policy/context-only refusals", async () => {
  const db = await fixture(),
    plan = {
      source: { app: "radarr", version: "fixture" },
      items: [
        {
          kind: "naming",
          name: "Naming",
          action: "create",
          payload: { settings: { "naming.movieFile": "{MovieTitle}" } },
        },
      ],
    } as MigrationPlan;
  const result = await applyPlan(db, plan, undefined, {
    beforeConfigurationMutation: (trx, items) => beginMigrationConfigRestorePoint(trx, items),
  });
  expect(result.failed).toHaveLength(0);
  const point = (await listConfigRestorePoints(db)).points[0]!;
  const preview = await previewConfigRestorePoint(db, point.id);
  expect(preview.restorable).toBe(true);
  await restoreConfigPoint(db, point.id, preview.revision, authorize);
  expect(
    await db
      .selectFrom("app_settings")
      .select("key")
      .where("key", "=", "naming.movieFile")
      .executeTakeFirst()
  ).toBeUndefined();
  const id = await profile(db);
  const contextId = await db.transaction().execute(async (trx) =>
    (
      await beginConfigRestorePoint(trx, {
        operation: "library.rename.configuration-context",
        context: true,
        selection: [{ table: "quality_profiles", ids: [id] }],
      })
    )()
  );
  expect((await previewConfigRestorePoint(db, contextId!)).reason).toBe(
    "configuration-context-only"
  );
});

it("FE084 rename context restore binds original targets, current cells and actor; later edits require another review and produce an undo point", async () => {
  const db = await fixture(),
    key = "naming.movieFile",
    absentKey = "naming.movieFolder",
    at = nowIso();
  await db.insertInto("app_settings").values({ key, value: "Original", updated_at: at }).execute();
  const point = (await db.transaction().execute(async (trx) =>
    (
      await beginConfigRestorePoint(trx, {
        operation: "library.rename.configuration-context",
        context: true,
        selection: [{ table: "app_settings", ids: [key, absentKey] }],
      })
    )()
  ))!;
  const stored = await db
    .selectFrom("config_docs")
    .select("content")
    .where("id", "=", point)
    .executeTakeFirstOrThrow();
  await db.updateTable("app_settings").set({ value: "Later" }).where("key", "=", key).execute();
  await db
    .insertInto("app_settings")
    .values({ key: absentKey, value: "New override", updated_at: at })
    .execute();
  const preview = await previewConfigRestorePoint(db, point, undefined, "actor-A");
  expect(preview.restorable).toBe(true);
  await expect(
    restoreConfigPoint(db, point, preview.revision, authorize, undefined, "actor-B")
  ).rejects.toThrow("review changed");
  await db.updateTable("app_settings").set({ value: "Newest" }).where("key", "=", key).execute();
  await expect(
    restoreConfigPoint(db, point, preview.revision, authorize, undefined, "actor-A")
  ).rejects.toThrow("review changed");
  const fresh = await previewConfigRestorePoint(db, point, undefined, "actor-A");
  const restored = await restoreConfigPoint(
    db,
    point,
    fresh.revision,
    authorize,
    undefined,
    "actor-A"
  );
  expect(
    (
      await db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", key)
        .executeTakeFirstOrThrow()
    ).value
  ).toBe("Original");
  expect(
    await db
      .selectFrom("app_settings")
      .select("key")
      .where("key", "=", absentKey)
      .executeTakeFirst()
  ).toBeUndefined();
  expect(
    (
      await db
        .selectFrom("config_docs")
        .select("content")
        .where("id", "=", point)
        .executeTakeFirstOrThrow()
    ).content
  ).toBe(stored.content);
  const undo = await previewConfigRestorePoint(db, restored.undoPointId!);
  expect(undo.restorable).toBe(true);
  await restoreConfigPoint(db, restored.undoPointId!, undo.revision, authorize);
  expect(
    (
      await db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", key)
        .executeTakeFirstOrThrow()
    ).value
  ).toBe("Newest");
});

it("FE084 bounds a large before→target review with explicit count/byte truncation", async () => {
  const db = await fixture(),
    ids: string[] = [];
  for (let i = 0; i < 101; i++) ids.push(await profile(db));
  const point = (await db.transaction().execute(async (trx) => {
    const finish = await beginConfigRestorePoint(trx, {
      operation: "policy.profile.batch",
      selection: [{ table: "quality_profiles", ids }],
    });
    await trx
      .updateTable("quality_profiles")
      .set({ cutoff_format_score: 123 })
      .where("id", "in", ids)
      .execute();
    return finish();
  }))!;
  const preview = await previewConfigRestorePoint(db, point);
  expect(preview.review).toMatchObject({
    totalChanges: 101,
    shownChanges: 100,
    totalFields: 101,
    shownFields: 100,
    truncated: true,
  });
  expect(Buffer.byteLength(JSON.stringify(preview.changes))).toBeLessThan(65536);
  expect(preview.changes[0]!.values).toEqual([
    {
      field: "cutoff_format_score",
      current: { state: "value", value: 123, truncated: false },
      target: { state: "value", value: null, truncated: false },
    },
  ]);
});

it("FE084 redacts legacy connection host URLs and malformed hosts while retaining strict bare hostname/IP facts", async () => {
  const db = await fixture(),
    cipher = new SecretBox("restore-host-key-at-least-32-chars"),
    id = randomUUID(),
    at = nowIso();
  await db
    .insertInto("download_clients")
    .values({
      id,
      name: "Client",
      kind: "qbittorrent",
      enabled: 0,
      priority: 1,
      host: "https://old-user:old-password@old.example.invalid/secret-path?key=old-key",
      port: 443,
      use_ssl: 1,
      url_base: null,
      username: null,
      password: null,
      api_key: null,
      category: null,
      settings: "{}",
      created_at: at,
      updated_at: at,
    })
    .execute();
  async function changed(host: string) {
    const point = await db.transaction().execute(async (trx) => {
      const finish = await beginConfigRestorePoint(trx, {
        operation: "connection.host",
        selection: [{ table: "download_clients", ids: [id] }],
        cipher,
      });
      await trx.updateTable("download_clients").set({ host }).where("id", "=", id).execute();
      return finish();
    });
    const preview = await previewConfigRestorePoint(db, point!, cipher);
    return preview.changes[0]!.values.find((value) => value.field === "host")!;
  }
  const url = await changed(
    "https://new-user:new-password@new.example.invalid/private-path?token=new-token"
  );
  expect(url).toMatchObject({
    current: { state: "value", value: "https://new.example.invalid", truncated: true },
    target: { state: "value", value: "https://old.example.invalid", truncated: true },
  });
  expect(JSON.stringify(url)).not.toMatch(/password|private-path|secret-path|new-token|old-key/);
  expect((await changed("user@host/private?key=secret")).current).toEqual({
    state: "redacted",
    present: true,
  });
  expect((await changed("nas.example.invalid")).current).toEqual({
    state: "value",
    value: "nas.example.invalid",
    truncated: false,
  });
  expect((await changed("[2001:db8::1]")).current).toEqual({
    state: "value",
    value: "[2001:db8::1]",
    truncated: false,
  });
});

it("FE084 removal proof restores an unused new profile, but refuses real JSON/FK references without cascading library/history", async () => {
  const db = await fixture(),
    baseline = await defaultProfile(db),
    row = await db
      .selectFrom("quality_profiles")
      .selectAll()
      .where("id", "=", baseline)
      .executeTakeFirstOrThrow(),
    id = randomUUID();
  const point = (await db.transaction().execute(async (trx) => {
    const finish = await beginConfigRestorePoint(trx, {
      operation: "policy.profile.create",
      selection: [{ table: "quality_profiles", ids: [id] }],
    });
    await trx
      .insertInto("quality_profiles")
      .values({
        ...row,
        id,
        name: "Unused new profile",
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    return finish();
  }))!;
  const preview = await previewConfigRestorePoint(db, point);
  expect(preview.restorable, JSON.stringify(preview)).toBe(true);
  const setup = await new RepresentationProfileRepository(db).create({
    name: "Live JSON reference",
    domain: "movie",
    slots: [
      {
        key: "default",
        label: "Default",
        qualityProfileId: id,
        rootFolderId: null,
        clientTag: null,
        required: true,
      },
    ],
  });
  expect((await previewConfigRestorePoint(db, point)).reason).toBe("dependency-changed");
  await expect(restoreConfigPoint(db, point, preview.revision, authorize)).rejects.toThrow(
    "dependency-changed"
  );
  await db.deleteFrom("representation_profiles").where("id", "=", setup).execute();
  await db.schema
    .createTable("restore_reference_history")
    .addColumn("id", "text", (column) => column.primaryKey())
    .addColumn("profile_id", "text", (column) =>
      column.notNull().references("quality_profiles.id").onDelete("cascade")
    )
    .execute();
  await sql`insert into restore_reference_history(id,profile_id) values('retained-history',${id})`.execute(
    db
  );
  await expect(restoreConfigPoint(db, point, preview.revision, authorize)).rejects.toThrow(
    "dependency-changed"
  );
  expect((await sql`select * from restore_reference_history`.execute(db)).rows).toHaveLength(1);
  expect(
    await db.selectFrom("quality_profiles").select("id").where("id", "=", id).executeTakeFirst()
  ).toBeTruthy();
  await sql`delete from restore_reference_history`.execute(db);
  const restored = await restoreConfigPoint(db, point, preview.revision, authorize);
  expect(
    await db.selectFrom("quality_profiles").select("id").where("id", "=", id).executeTakeFirst()
  ).toBeUndefined();
  const undo = await previewConfigRestorePoint(db, restored.undoPointId!);
  expect(undo.restorable).toBe(true);
  await restoreConfigPoint(db, restored.undoPointId!, undo.revision, authorize);
  expect(
    (
      await db
        .selectFrom("quality_profiles")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow()
    ).name
  ).toBe("Unused new profile");
});

it("FE084 removal proof treats a native imported profile/format batch prospectively and can undo the whole removal", async () => {
  const db = await fixture();
  await defaultProfile(db);
  const plan = {
    source: { app: "radarr", version: "fixture" },
    items: [
      {
        kind: "custom-format",
        name: "Restore language",
        action: "create",
        payload: {
          name: "Restore language",
          spec: { conditions: [{ type: "language", languages: ["nl"] }] },
        },
      },
      {
        kind: "quality-profile",
        name: "Restore profile",
        action: "create",
        payload: {
          name: "Restore profile",
          allowed: ["WEBDL-1080p"],
          cutoff: "WEBDL-1080p",
          upgradesAllowed: true,
          minFormatScore: 0,
          cutoffFormatScore: null,
          formatScores: { "Restore language": 10 },
          sizeLimits: {},
          qualityGroups: null,
        },
      },
    ],
  } as MigrationPlan;
  const applied = await applyPlan(db, plan, undefined, {
    // Capture order is not dependency order: undo must recreate the format before its profile.
    beforeConfigurationMutation: (trx, items) =>
      beginMigrationConfigRestorePoint(trx, [...items].reverse()),
  });
  expect(applied.failed).toEqual([]);
  const point = (await listConfigRestorePoints(db)).points[0]!,
    preview = await previewConfigRestorePoint(db, point.id);
  expect(preview.restorable, JSON.stringify(preview)).toBe(true);
  const restored = await restoreConfigPoint(db, point.id, preview.revision, authorize);
  expect(
    await db
      .selectFrom("custom_formats")
      .select("id")
      .where("name", "=", "Restore language")
      .executeTakeFirst()
  ).toBeUndefined();
  expect(
    await db
      .selectFrom("quality_profiles")
      .select("id")
      .where("name", "=", "Restore profile")
      .executeTakeFirst()
  ).toBeUndefined();
  const undo = await previewConfigRestorePoint(db, restored.undoPointId!);
  expect(undo.restorable, JSON.stringify(undo)).toBe(true);
  await restoreConfigPoint(db, restored.undoPointId!, undo.revision, authorize);
  const format = await db
    .selectFrom("custom_formats")
    .select("id")
    .where("name", "=", "Restore language")
    .executeTakeFirstOrThrow();
  expect(
    JSON.parse(
      (
        await db
          .selectFrom("quality_profiles")
          .select("format_scores")
          .where("name", "=", "Restore profile")
          .executeTakeFirstOrThrow()
      ).format_scores
    )
  ).toEqual({ [format.id]: 10 });
  expect(
    await db.selectFrom("config_docs").select("id").where("kind", "=", "custom-formats").execute()
  ).toHaveLength(3);
});

it("FE084 removal proof deletes an unused sealed connection with only native derived cascades and holds opaque live intent", async () => {
  const db = await fixture(),
    cipher = new SecretBox("restore-unused-client-32-character-key");
  const plan = {
    source: { app: "radarr", version: "fixture" },
    items: [
      {
        kind: "download-client",
        name: "Unused native client",
        action: "create",
        payload: {
          name: "Unused native client",
          kind: "qbittorrent",
          host: "localhost",
          port: 8080,
          useSsl: false,
          urlBase: null,
          username: "fixture",
          password: "sealed-password",
          apiKey: null,
          category: "movies",
          enabled: false,
          priority: 1,
        },
      },
    ],
  } as MigrationPlan;
  expect(
    (
      await applyPlan(db, plan, cipher, {
        beforeConfigurationMutation: (trx, items) =>
          beginMigrationConfigRestorePoint(trx, items, cipher),
      })
    ).failed
  ).toEqual([]);
  const client = await db.selectFrom("download_clients").selectAll().executeTakeFirstOrThrow(),
    at = nowIso();
  await db
    .insertInto("download_client_path_checks")
    .values({
      client_id: client.id,
      verdict: "no_evidence",
      bad_folders: 0,
      bad_mappings: 0,
      checked_at: at,
    })
    .execute();
  await db
    .insertInto("download_client_throughput_samples")
    .values({ client_id: client.id, sampled_at: at, download_bps: 0 })
    .execute();
  const point = (await listConfigRestorePoints(db)).points[0]!,
    preview = await previewConfigRestorePoint(db, point.id, cipher);
  expect(preview.restorable, JSON.stringify(preview)).toBe(true);
  await db
    .insertInto("app_settings")
    .values({ key: "restore.opaque-intent", value: "{unreadable", updated_at: at })
    .execute();
  expect((await previewConfigRestorePoint(db, point.id, cipher)).reason).toBe(
    "created-row-reference-proof-unavailable"
  );
  await expect(
    restoreConfigPoint(db, point.id, preview.revision, authorize, cipher)
  ).rejects.toThrow("proof-unavailable");
  await db.deleteFrom("app_settings").where("key", "=", "restore.opaque-intent").execute();
  await restoreConfigPoint(db, point.id, preview.revision, authorize, cipher);
  expect(await db.selectFrom("download_clients").selectAll().execute()).toEqual([]);
  expect(await db.selectFrom("download_client_path_checks").selectAll().execute()).toEqual([]);
  expect(await db.selectFrom("download_client_throughput_samples").selectAll().execute()).toEqual(
    []
  );
  expect(
    await db.selectFrom("config_docs").select("id").where("id", "=", point.id).executeTakeFirst()
  ).toBeTruthy();
});

it("FE084 captures remaining migration restrictions, language profiles and numeric tags without erasing live bindings", async () => {
  const db = await fixture(),
    at = nowIso();
  await db
    .insertInto("language_profiles")
    .values({
      id: randomUUID(),
      name: "Existing language",
      requirements: '[{"language":"en","forced":"no","hearingImpaired":"no"}]',
      audio_exclusions: "[]",
      equivalences: "{}",
      created_at: "2000-01-01T00:00:00.000Z",
    })
    .execute();
  const plan = {
    source: { app: "sonarr", version: "fixture" },
    items: [
      {
        kind: "release-restriction",
        name: "Required",
        action: "create",
        payload: {
          sourceId: "a".repeat(64),
          spec: {
            name: "Required",
            enabled: true,
            mode: "require",
            scope: { type: "domain", id: "series" },
            alternatives: [{ type: "phrase", value: "Dutch" }],
            preferenceScore: 0,
          },
        },
      },
      {
        kind: "release-restriction",
        name: "Rejected",
        action: "create",
        payload: {
          sourceId: "b".repeat(64),
          spec: {
            name: "Rejected",
            enabled: true,
            mode: "reject",
            scope: { type: "domain", id: "series" },
            alternatives: [{ type: "phrase", value: "BadGroup" }],
            preferenceScore: 0,
          },
        },
      },
      {
        kind: "language-profile",
        name: "Dutch",
        action: "create",
        payload: {
          name: "Dutch",
          requirements: [{ language: "nl", forced: "no", hearingImpaired: "no" }],
        },
      },
      { kind: "tag", name: "Imported tag", action: "create", payload: { label: "Imported tag" } },
      {
        kind: "subtitle-default",
        name: "Series subtitle default",
        action: "create",
        payload: { domain: "series", profileName: "Dutch" },
      },
    ],
  } as MigrationPlan;
  const failedCapture = await applyPlan(
    db,
    { ...plan, items: plan.items.filter((item) => item.kind === "release-restriction") },
    undefined,
    {
      beforeConfigurationMutation: async () => async () => {
        throw new Error("Restore capture refused");
      },
    }
  );
  expect(failedCapture.failed).toHaveLength(2);
  expect(await db.selectFrom("release_restrictions").selectAll().execute()).toEqual([]);
  const applied = await applyPlan(db, plan, undefined, {
    beforeConfigurationMutation: (trx, items) => beginMigrationConfigRestorePoint(trx, items),
    authorizeSettingsMutation: async () => true,
  });
  expect(applied.failed).toEqual([]);
  const points = (await listConfigRestorePoints(db)).points;
  expect(points).toHaveLength(4);
  const previews = await Promise.all(
    points.map((point) => previewConfigRestorePoint(db, point.id))
  );
  const restriction = previews.find((view) =>
    view.changes.some((cell) => cell.table === "release_restrictions")
  )!;
  expect(restriction.restorable, JSON.stringify(restriction)).toBe(true);
  expect(restriction.changes).toHaveLength(2);
  const undone = await restoreConfigPoint(db, restriction.id, restriction.revision, authorize);
  expect(await db.selectFrom("release_restrictions").selectAll().execute()).toEqual([]);
  const redo = await previewConfigRestorePoint(db, undone.undoPointId!);
  await restoreConfigPoint(db, redo.id, redo.revision, authorize);
  expect(
    (await db.selectFrom("release_restrictions").selectAll().execute()).map((row) => row.version)
  ).toEqual([2, 2]);
  const tagPreview = previews.find((view) =>
    view.changes.some((cell) => cell.table === "compat_tags")
  )!;
  const tag = await db.selectFrom("compat_tags").selectAll().executeTakeFirstOrThrow();
  await db
    .insertInto("resource_tags")
    .values({ resource_ref: `movie:${randomUUID()}`, tag_id: tag.id, created_at: at })
    .execute();
  expect((await previewConfigRestorePoint(db, tagPreview.id)).reason).toBe("dependency-changed");
  await db.deleteFrom("resource_tags").where("tag_id", "=", tag.id).execute();
  await restoreConfigPoint(db, tagPreview.id, tagPreview.revision, authorize);
  expect(await db.selectFrom("compat_tags").selectAll().execute()).toEqual([]);
  const language = previews.find((view) =>
    view.changes.some((cell) => cell.table === "language_profiles")
  )!;
  expect(language.reason).toBe("dependency-changed");
  const domainDefault = previews.find((view) =>
    view.changes.some(
      (cell) => cell.table === "app_settings" && cell.key === "subtitles.defaultProfile.series"
    )
  )!;
  expect(domainDefault.restorable, JSON.stringify(domainDefault)).toBe(true);
  await restoreConfigPoint(db, domainDefault.id, domainDefault.revision, authorize);
  const freshLanguage = await previewConfigRestorePoint(db, language.id);
  expect(freshLanguage.restorable, JSON.stringify(freshLanguage)).toBe(true);
  await restoreConfigPoint(db, freshLanguage.id, freshLanguage.revision, authorize);
  expect(
    (await db.selectFrom("language_profiles").selectAll().execute()).map((row) => row.name)
  ).toEqual(["Existing language"]);
});

it("FE084 restores native representation defaults and original IDs while refusing dependency drift", async () => {
  const db = await fixture(),
    qualityId = await defaultProfile(db),
    rootId = randomUUID();
  await db
    .insertInto("root_folders")
    .values({
      id: rootId,
      domain: "movie",
      path: "/fixture/movie-root",
      label: "Movie root",
      created_at: nowIso(),
    })
    .execute();
  const repo = new RepresentationProfileRepository(db, (trx) =>
    beginConfigRestorePoint(trx, {
      operation: "representation.profile.update",
      selection: [{ table: "representation_profiles", all: true }],
    })
  );
  const slots = [
    {
      key: "default",
      label: "Main",
      qualityProfileId: qualityId,
      rootFolderId: rootId,
      clientTag: null,
      required: true,
    },
  ];
  const original = await repo.create({
    name: "Original setup",
    domain: "movie",
    slots,
    isDefault: true,
  });
  const replacement = await repo.create({
    name: "Replacement setup",
    domain: "movie",
    slots,
    isDefault: true,
  });
  const point = (await listConfigRestorePoints(db)).points[0]!,
    preview = await previewConfigRestorePoint(db, point.id);
  expect(preview.restorable, JSON.stringify(preview)).toBe(true);
  expect(preview.changes).toHaveLength(2);
  await db
    .updateTable("root_folders")
    .set({ path: "/fixture/changed-root" })
    .where("id", "=", rootId)
    .execute();
  expect((await previewConfigRestorePoint(db, point.id)).reason).toBe("dependency-changed");
  await db
    .updateTable("root_folders")
    .set({ path: "/fixture/movie-root" })
    .where("id", "=", rootId)
    .execute();
  const restored = await restoreConfigPoint(db, point.id, preview.revision, authorize);
  expect((await repo.defaultFor("movie"))?.id).toBe(original);
  expect(await repo.get(replacement)).toBeUndefined();
  const undo = await previewConfigRestorePoint(db, restored.undoPointId!);
  expect(undo.restorable, JSON.stringify(undo)).toBe(true);
  await restoreConfigPoint(db, undo.id, undo.revision, authorize);
  expect((await repo.defaultFor("movie"))?.id).toBe(replacement);
  expect((await repo.get(original))?.isDefault).toBe(false);
  await repo.update(replacement, { isDefault: false });
  const unsetPoint = (await listConfigRestorePoints(db)).points[0]!,
    unsetReview = await previewConfigRestorePoint(db, unsetPoint.id);
  expect(unsetReview.restorable, JSON.stringify(unsetReview)).toBe(true);
  const third = await repo.create({
    name: "Later third default",
    domain: "movie",
    slots,
    isDefault: true,
  });
  expect((await previewConfigRestorePoint(db, unsetPoint.id)).reason).toBe("dependency-changed");
  await expect(
    restoreConfigPoint(db, unsetPoint.id, unsetReview.revision, authorize)
  ).rejects.toThrow("dependency-changed");
  expect((await repo.defaultFor("movie"))?.id).toBe(third);
  expect((await repo.get(replacement))?.isDefault).toBe(false);
});

it("FE084 actual API captures a naming save and requires fresh admin, Observe permission and reviewed revision for restore", async () => {
  const ctx = await createSqliteTestDb(),
    db = ctx.handle.db,
    dir = mkdtempSync(path.join(tmpdir(), "mediarr-config-restore-"));
  const runtime = createRuntime(db, { dataDir: dir });
  const app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
  });
  try {
    const url = "/api/v1/configuration/restore-points";
    expect((await app.inject({ url })).statusCode).toBe(401);
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "restore-admin", password: "correct-horse-battery" },
    });
    const headers = {
      cookie: `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`,
    };
    const mode = async (value: string) => {
      await db
        .insertInto("app_settings")
        .values({ key: "runtime.denyAllSideEffects", value, updated_at: nowIso() })
        .onConflict((oc) => oc.column("key").doUpdateSet({ value }))
        .execute();
    };
    await db
      .insertInto("app_settings")
      .values({ key: "naming.movieFile", value: "Before {MovieTitle}", updated_at: nowIso() })
      .execute();
    await mode("0");
    const save = await app.inject({
      method: "PUT",
      url: "/api/v1/naming/templates/movieFile",
      headers,
      payload: { template: "After {MovieTitle}" },
    });
    expect(save.statusCode, save.body).toBe(200);
    const list = await app.inject({ url, headers });
    expect(list.statusCode, list.body).toBe(200);
    const id = list.json().points[0].id;
    const preview = await app.inject({ url: `${url}/${id}`, headers });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json().restorable).toBe(true);
    expect(
      preview.json().changes[0].values.find((value: { field: string }) => value.field === "value")
    ).toMatchObject({
      current: { state: "value", value: "After {MovieTitle}" },
      target: { state: "value", value: "Before {MovieTitle}" },
    });
    const restoreUrl = `${url}/${id}/restore`,
      payload = { expectedRevision: preview.json().revision };
    await mode("1");
    expect(
      (await app.inject({ method: "POST", url: restoreUrl, headers, payload })).statusCode
    ).toBe(503);
    expect((await app.inject({ url: `${url}/${id}`, headers })).statusCode).toBe(200);
    await mode("0");
    expect(
      (
        await app.inject({
          method: "POST",
          url: restoreUrl,
          headers,
          payload: { expectedRevision: "0".repeat(64) },
        })
      ).statusCode
    ).toBe(409);
    const restored = await app.inject({ method: "POST", url: restoreUrl, headers, payload });
    expect(restored.statusCode, restored.body).toBe(200);
    expect(
      (
        await db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "naming.movieFile")
          .executeTakeFirstOrThrow()
      ).value
    ).toBe("Before {MovieTitle}");
    expect(
      (await app.inject({ method: "POST", url: restoreUrl, headers, payload })).statusCode
    ).toBe(409);
    // Native profile writers use their real existing CAS routes, with capture in the owning TX.
    const language = await app.inject({
      method: "POST",
      url: "/api/v1/subtitles/profiles",
      headers,
      payload: { name: "Original language", requirements: [{ language: "en" }] },
    });
    expect(language.statusCode, language.body).toBe(201);
    const languageId = language.json().id;
    const languageEdit = await app.inject({
      method: "PUT",
      url: `/api/v1/subtitles/profiles/${languageId}`,
      headers,
      payload: {
        name: "Edited language",
        requirements: [{ language: "nl" }],
        expectedRevision: language.json().revision,
      },
    });
    expect(languageEdit.statusCode, languageEdit.body).toBe(200);
    const languagePoint = (await listConfigRestorePoints(db)).points[0]!;
    expect(languagePoint.operation).toBe("subtitle.profile.update");
    const languageView = (await app.inject({ url: `${url}/${languagePoint.id}`, headers })).json();
    const languageRestore = await app.inject({
      method: "POST",
      url: `${url}/${languagePoint.id}/restore`,
      headers,
      payload: { expectedRevision: languageView.revision },
    });
    expect(languageRestore.statusCode, languageRestore.body).toBe(200);
    expect(
      (
        await db
          .selectFrom("language_profiles")
          .selectAll()
          .where("id", "=", languageId)
          .executeTakeFirstOrThrow()
      ).name
    ).toBe("Original language");
    const staleLanguageEdit = await app.inject({
      method: "PUT",
      url: `/api/v1/subtitles/profiles/${languageId}`,
      headers,
      payload: {
        name: "Stale edit",
        requirements: [{ language: "en" }],
        expectedRevision: language.json().revision,
      },
    });
    expect(staleLanguageEdit.statusCode, staleLanguageEdit.body).toBe(409);
    const delayId = randomUUID();
    await db
      .insertInto("delay_profiles")
      .values({
        id: delayId,
        name: "Original delay",
        preferred_protocol: "either",
        torrent_delay_minutes: 0,
        usenet_delay_minutes: 0,
        bypass_above_format_score: null,
        created_at: nowIso(),
        media_domains: null,
        tag_ids: null,
      })
      .execute();
    const delayCurrent = (
      await app.inject({ url: "/api/v1/studio/delay-profiles", headers })
    ).json();
    const delayEdit = await app.inject({
      method: "PUT",
      url: `/api/v1/studio/delay-profiles/${delayId}`,
      headers,
      payload: {
        name: "Changed delay",
        preferredProtocol: "torrent",
        torrentDelayMinutes: 45,
        usenetDelayMinutes: 0,
        bypassAboveFormatScore: null,
        expectedRevision: delayCurrent.revision,
      },
    });
    expect(delayEdit.statusCode, delayEdit.body).toBe(200);
    const delayPoint = (await listConfigRestorePoints(db)).points[0]!;
    expect(delayPoint.operation).toBe("delay.profile.updated");
    const delayView = (await app.inject({ url: `${url}/${delayPoint.id}`, headers })).json();
    const delayRestore = await app.inject({
      method: "POST",
      url: `${url}/${delayPoint.id}/restore`,
      headers,
      payload: { expectedRevision: delayView.revision },
    });
    expect(delayRestore.statusCode, delayRestore.body).toBe(200);
    expect(
      (
        await db
          .selectFrom("delay_profiles")
          .selectAll()
          .where("id", "=", delayId)
          .executeTakeFirstOrThrow()
      ).torrent_delay_minutes
    ).toBe(0);
    await db
      .updateTable("users")
      .set({ role: "user" })
      .where("username", "=", "restore-admin")
      .execute();
    expect((await app.inject({ url, headers })).statusCode).toBe(403);
    expect(
      (await app.inject({ method: "POST", url: restoreUrl, headers, payload })).statusCode
    ).toBe(403);
  } finally {
    await app.close();
    await runtime.stop();
    await ctx.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
