import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { QUALITIES } from "@mediarr/release-engine";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-migapi-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_SECRET_KEY: "migration-api-disposable-master-key",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp, masterKey: config.secretKey.reveal() });
  app = await buildApp({
    config,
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
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;

  await dbCtx.handle.db
    .insertInto("indexers")
    .values({
      id: randomUUID(),
      name: "SecretNab",
      protocol: "torznab",
      enabled: 1,
      priority: 25,
      url: "https://nab.example/api",
      api_key: "super-secret-key",
      categories: "[2000]",
      definition_id: null,
      settings: "{}",
      request_delay_ms: null,
      rate_limit_per_hour: null,
      query_limit_per_day: null,
      grab_limit_per_day: null,
      minimum_seeders: null,
      seed_ratio: null,
      seed_time_minutes: null,
      pack_seed_time_minutes: null,
      proxy: null,
      created_at: nowIso(),
      updated_at: nowIso(),
    })
    .execute();
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("config bundles", () => {
  let bundle: Record<string, unknown>;

  it("roundtrips ordered quality groups and rejects malformed groups before importing", async () => {
    const db = dbCtx.handle.db;
    const groups = [["CAM", "TELESYNC"], ...QUALITIES.slice(2).map((q) => [q])];
    await db
      .insertInto("quality_profiles")
      .values({
        id: "bundle-grouped",
        name: "Bundle grouped",
        items: JSON.stringify(["CAM", "TELESYNC"]),
        cutoff: "CAM",
        quality_groups: JSON.stringify(groups),
        upgrades_allowed: 1,
        min_format_score: 0,
        cutoff_format_score: null,
        format_scores: "{}",
        size_limits: "{}",
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    const exported = await app.inject({
      method: "POST",
      url: "/api/v1/config/export",
      headers: { cookie },
    });
    expect(exported.statusCode).toBe(200);
    const profile = exported
      .json()
      .qualityProfiles.find((p: { name: string }) => p.name === "Bundle grouped");
    expect(profile.qualityGroups).toEqual(groups);
    await db.deleteFrom("quality_profiles").where("id", "=", "bundle-grouped").execute();
    const imported = await app.inject({
      method: "POST",
      url: "/api/v1/config/import",
      headers: { cookie },
      payload: { bundle: { version: 1, qualityProfiles: [profile] } },
    });
    expect(imported.statusCode, imported.body).toBe(200);
    expect(imported.json().result.failed).toEqual([]);
    expect(
      JSON.parse(
        (
          await db
            .selectFrom("quality_profiles")
            .selectAll()
            .where("name", "=", "Bundle grouped")
            .executeTakeFirstOrThrow()
        ).quality_groups!
      )
    ).toEqual(groups);
    const invalid = await app.inject({
      method: "POST",
      url: "/api/v1/config/import",
      headers: { cookie },
      payload: {
        bundle: {
          version: 1,
          qualityProfiles: [{ ...profile, name: "Must not import", qualityGroups: [["CAM"]] }],
        },
      },
    });
    expect(invalid.statusCode).toBe(400);
    expect(
      await db
        .selectFrom("quality_profiles")
        .select("id")
        .where("name", "=", "Must not import")
        .execute()
    ).toEqual([]);
  });

  it("exports the selected active delay including bypass and rejects a missing selection", async () => {
    const db = dbCtx.handle.db;
    for (const [id, name, delay] of [
      ["export-old", "Old", 1],
      ["export-active", "Selected", 45],
    ] as const) {
      await db
        .insertInto("delay_profiles")
        .values({
          id,
          name,
          preferred_protocol: "torrent",
          torrent_delay_minutes: delay,
          usenet_delay_minutes: delay,
          bypass_above_format_score: id === "export-active" ? 0 : null,
          created_at: id === "export-old" ? "2000-01-01T00:00:00.000Z" : nowIso(),
        })
        .execute();
    }
    await db
      .insertInto("app_settings")
      .values({ key: "delay.activeProfileId", value: "export-active", updated_at: nowIso() })
      .execute();
    try {
      const exported = await app.inject({
        method: "POST",
        url: "/api/v1/config/export",
        headers: { cookie },
      });
      expect(exported.statusCode).toBe(200);
      expect(exported.json().delayProfile).toMatchObject({
        name: "Selected",
        scope: "global-active",
        torrentDelayMinutes: 45,
        bypassAboveFormatScore: 0,
      });
      const imported = await app.inject({
        method: "POST",
        url: "/api/v1/config/import",
        headers: { cookie },
        payload: { bundle: exported.json() },
      });
      expect(imported.statusCode).toBe(200);
      expect(imported.json().result.failed).toEqual([]);
      expect(
        imported.json().unsupported.some((note: { area: string }) => note.area === "delay-profile")
      ).toBe(true);
      const report = await db
        .selectFrom("migration_reports")
        .select("plan")
        .where("id", "=", imported.json().reportId)
        .executeTakeFirstOrThrow();
      expect(
        JSON.parse(report.plan).unsupported.some(
          (note: { area: string }) => note.area === "delay-profile"
        )
      ).toBe(true);
      expect(
        (
          await db
            .selectFrom("delay_profiles")
            .selectAll()
            .where("id", "=", "export-old")
            .executeTakeFirstOrThrow()
        ).torrent_delay_minutes
      ).toBe(1);
      expect(
        (
          await db
            .selectFrom("delay_profiles")
            .selectAll()
            .where("id", "=", "export-active")
            .executeTakeFirstOrThrow()
        ).torrent_delay_minutes
      ).toBe(45);
      expect(
        (
          await db
            .selectFrom("app_settings")
            .select("value")
            .where("key", "=", "delay.activeProfileId")
            .executeTakeFirstOrThrow()
        ).value
      ).toBe("export-active");
      await db
        .updateTable("app_settings")
        .set({ value: "missing-export-profile" })
        .where("key", "=", "delay.activeProfileId")
        .execute();
      expect(
        (await app.inject({ method: "POST", url: "/api/v1/config/export", headers: { cookie } }))
          .statusCode
      ).toBe(409);
    } finally {
      await db.deleteFrom("app_settings").where("key", "=", "delay.activeProfileId").execute();
      await db
        .deleteFrom("delay_profiles")
        .where("id", "in", ["export-old", "export-active"])
        .execute();
    }
  });

  it("exports secrets as REFERENCES, never values", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/config/export",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    bundle = res.json();
    expect(JSON.stringify(bundle)).not.toContain("super-secret-key");
    const indexer = (bundle.indexers as { name: string; apiKey: unknown }[])[0]!;
    expect(indexer.apiKey).toEqual({ $secretRef: "indexer:SecretNab:apiKey" });
  });

  it("imports a bundle resolving secret refs against existing rows", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/config/import",
      headers: { cookie },
      payload: { bundle },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.unresolvedSecrets).toEqual([]);
    expect(body.result.failed).toEqual([]);
    expect(body.result.created).toBe(0); // everything already exists → idempotent
  });

  it("reports unresolvable secret refs instead of silently importing broken credentials", async () => {
    await dbCtx.handle.db.deleteFrom("indexers").where("name", "=", "SecretNab").execute();
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/config/import",
      headers: { cookie },
      payload: { bundle },
    });
    const body = res.json();
    expect(body.unresolvedSecrets).toEqual(["indexer:SecretNab:apiKey"]);
    expect(body.result.created).toBeGreaterThanOrEqual(1); // recreated, minus the secret
    const row = await dbCtx.handle.db
      .selectFrom("indexers")
      .selectAll()
      .where("name", "=", "SecretNab")
      .executeTakeFirstOrThrow();
    expect(row.api_key).toBeNull();
  });

  it("stored reports are redacted", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/migration/reports",
      headers: { cookie },
    });
    expect(res.json().reports.length).toBeGreaterThanOrEqual(2);
    const rows = await dbCtx.handle.db.selectFrom("migration_reports").selectAll().execute();
    for (const row of rows) expect(row.plan).not.toContain("super-secret-key");
  });
});

describe("config import preview", () => {
  const call = (url: string, payload: unknown) =>
    app.inject({
      method: "POST",
      url: `/api/v1${url}`,
      headers: { cookie },
      payload: payload as never,
    });

  it("shows per-item effects against the current configuration and binds import to the preview", async () => {
    const current = (await call("/config/export", undefined)).json();
    const existingProfile = current.qualityProfiles[0];
    const bundle = {
      version: 1,
      qualityProfiles: [
        existingProfile,
        { ...existingProfile, name: "Preview-new-profile" },
        {
          ...existingProfile,
          name: existingProfile.name,
          upgradesAllowed: !existingProfile.upgradesAllowed,
        },
      ].slice(0, 2),
    };
    const changed = {
      ...bundle,
      qualityProfiles: [{ ...existingProfile, upgradesAllowed: !existingProfile.upgradesAllowed }],
    };

    const preview = await call("/config/import/preview", { bundle });
    expect(preview.statusCode, preview.body).toBe(200);
    const body = preview.json();
    const effect = (kind: string, name: string) =>
      body.items.find(
        (item: { kind: string; name: string }) => item.kind === kind && item.name === name
      );
    expect(effect("quality-profile", existingProfile.name)).toMatchObject({ effect: "unchanged" });
    expect(effect("quality-profile", "Preview-new-profile")).toMatchObject({ effect: "create" });
    const naming = (
      await call("/config/import/preview", {
        bundle: { version: 1, naming: { "naming.movieFile": "{Movie Title} [{Quality Full}]" } },
      })
    ).json();
    expect(naming.items[0]).toMatchObject({ kind: "naming", name: "naming.movieFile" });
    expect(naming.items[0].effect).toMatch(/^(create|update)$/);
    expect(body.digest).toMatch(/^[0-9a-f]{64}$/);

    const keep = (await call("/config/import/preview", { bundle: changed })).json();
    // The import itself refuses a differing same-name profile, so the preview says conflict.
    expect(
      keep.items.find((item: { kind: string }) => item.kind === "quality-profile")
    ).toMatchObject({ effect: "conflict" });

    // Nothing was written by previews.
    expect(
      await dbCtx.handle.db
        .selectFrom("quality_profiles")
        .select("id")
        .where("name", "=", "Preview-new-profile")
        .execute()
    ).toEqual([]);

    const stale = await call("/config/import", { bundle, expectedPreviewDigest: "0".repeat(64) });
    expect(stale.statusCode).toBe(409);
    const applied = await call("/config/import", { bundle, expectedPreviewDigest: body.digest });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(
      await dbCtx.handle.db
        .selectFrom("quality_profiles")
        .select("id")
        .where("name", "=", "Preview-new-profile")
        .execute()
    ).toHaveLength(1);
  });

  it("refuses naming entries that are not naming templates (no settings injection)", async () => {
    const readDeny = () => dbCtx.handle.db.selectFrom("app_settings").selectAll()
      .where("key", "=", "runtime.denyAllSideEffects").executeTakeFirst();
    const before = await readDeny();
    const injected = {
      version: 1,
      naming: { "naming.movieFile": "{Movie Title}", "runtime.denyAllSideEffects": before?.value === "0" ? "1" : "0" },
    };
    const preview = await call("/config/import/preview", { bundle: injected });
    expect(preview.statusCode).toBe(400);
    expect(preview.json().message).toMatch(/runtime\.denyAllSideEffects/);
    const imported = await call("/config/import", { bundle: injected });
    expect(imported.statusCode).toBe(400);
    expect(await readDeny()).toEqual(before);
  });

  it("flags a differing custom format as a conflict for the whole policy batch", async () => {
    const current = (await call("/config/export", undefined)).json();
    const format = current.customFormats[0];
    if (!format) return; // no seeded formats in this fixture
    const preview = (
      await call("/config/import/preview", {
        bundle: {
          version: 1,
          customFormats: [{ ...format, spec: { ...format.spec, negate: !format.spec.negate } }],
        },
      })
    ).json();
    expect(preview.items[0]).toMatchObject({ effect: "conflict" });
  });
});

describe("seerr rewire assistant", () => {
  it("describes the repoint steps and token status", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/migration/seerr-rewire",
      headers: { cookie },
    });
    const body = res.json();
    expect(body.steps.length).toBeGreaterThanOrEqual(3);
    expect(body.personas.radarr).toEqual({ urlBase: "/compat/radarr", tokenIssued: false });

    await app.inject({
      method: "POST",
      url: "/api/v1/tokens",
      headers: { cookie },
      payload: { name: "seerr-radarr", scopes: ["compat:radarr"] },
    });
    const after = await app.inject({
      method: "GET",
      url: "/api/v1/migration/seerr-rewire",
      headers: { cookie },
    });
    expect(after.json().personas.radarr.tokenIssued).toBe(true);
  });
});

describe("naming overrides", () => {
  it("reloadNaming applies valid imported templates and rejects invalid ones with an event", async () => {
    const db = dbCtx.handle.db;
    await db
      .insertInto("app_settings")
      .values({ key: "naming.movieFile", value: "{MovieTitle} [{Year}]", updated_at: nowIso() })
      .execute();
    await runtime.reloadNaming(); // must not throw
    await db
      .updateTable("app_settings")
      .set({ value: "{NotAToken}" })
      .where("key", "=", "naming.movieFile")
      .execute();
    await runtime.reloadNaming();
    const events = await runtime.events.list({ type: "naming.override.rejected" });
    expect(events.length).toBe(1);
  });
});

describe("custom format bundle identity", () => {
  it("prefers canonical IDs over colliding names and preserves expression, scope and score on import", async () => {
    const db = dbCtx.handle.db;
    const formatId = randomUUID();
    const collisionId = randomUUID();
    const profileId = randomUUID();
    const name = `Bundle expression ${formatId}`;
    const profileName = `Bundle profile ${profileId}`;
    const spec = {
      version: 2,
      conditions: [],
      expression: {
        op: "not",
        node: { op: "condition", condition: { type: "title", patterns: ["BAD"] } },
      },
    };
    const now = nowIso();
    await db
      .insertInto("custom_formats")
      .values([
        {
          id: collisionId,
          name: formatId,
          spec: JSON.stringify({ conditions: [] }),
          created_at: now,
          updated_at: now,
        },
        {
          id: formatId,
          name,
          spec: JSON.stringify(spec),
          media_domains: '["movie"]',
          trash_id: "fixture-guide",
          created_at: now,
          updated_at: now,
        },
      ])
      .execute();
    await db
      .insertInto("quality_profiles")
      .values({
        id: profileId,
        name: profileName,
        items: '["SD"]',
        quality_groups: null,
        cutoff: "SD",
        upgrades_allowed: 1,
        min_format_score: 0,
        cutoff_format_score: null,
        format_scores: JSON.stringify({ [formatId]: -100 }),
        size_limits: "{}",
        created_at: now,
        updated_at: now,
      })
      .execute();
    try {
      const exported = await app.inject({
        method: "POST",
        url: "/api/v1/config/export",
        headers: { cookie },
      });
      expect(exported.statusCode).toBe(200);
      const bundle = exported.json();
      const profile = bundle.qualityProfiles.find((p: { name: string }) => p.name === profileName);
      const format = bundle.customFormats.find((f: { name: string }) => f.name === name);
      expect(profile.formatScores).toEqual({ [name]: -100 });
      expect(format).toMatchObject({ spec, mediaDomains: ["movie"], trashId: "fixture-guide" });
      await db.deleteFrom("quality_profiles").where("id", "=", profileId).execute();
      await db.deleteFrom("custom_formats").where("id", "in", [formatId, collisionId]).execute();
      const imported = await app.inject({
        method: "POST",
        url: "/api/v1/config/import",
        headers: { cookie },
        payload: { bundle: { version: 1, qualityProfiles: [profile], customFormats: [format] } },
      });
      expect(imported.statusCode).toBe(200);
      const actual = await db
        .selectFrom("custom_formats")
        .selectAll()
        .where("name", "=", name)
        .executeTakeFirstOrThrow();
      const actualProfile = await db
        .selectFrom("quality_profiles")
        .selectAll()
        .where("name", "=", profileName)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(actual.spec)).toEqual(spec);
      expect(JSON.parse(actual.media_domains!)).toEqual(["movie"]);
      expect(JSON.parse(actualProfile.format_scores)).toEqual({ [actual.id]: -100 });
    } finally {
      await db.deleteFrom("quality_profiles").where("name", "=", profileName).execute();
      await db.deleteFrom("custom_formats").where("name", "in", [name, formatId]).execute();
    }
  });
});
