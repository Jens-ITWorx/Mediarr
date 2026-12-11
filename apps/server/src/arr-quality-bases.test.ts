import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

it("stages an immutable unbound quality basis under Observe with a scoped restore point", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-arr-base-"));
  const ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_DATA_DIR: dir,
  });
  const runtime = createRuntime(db, { dataDir: dir, masterKey: config.secretKey.reveal() });
  const app = await buildApp({
    config,
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(dir, "none"),
  });
  try {
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie =
      "mediarr_session=" + setup.cookies.find((item) => item.name === "mediarr_session")!.value;
    const headers = { cookie };
    const active = {
      id: "active",
      name: "Active",
      items: '["WEBDL-1080p"]',
      cutoff: "WEBDL-1080p",
      upgrades_allowed: 1,
      min_format_score: 10,
      cutoff_format_score: 20,
      format_scores: "{}",
      size_limits: "{}",
      // Some legacy profiles have an ISO timestamp without fractional seconds.
      created_at: new Date(Date.now() + 1000).toISOString().slice(0, 19) + "Z",
      updated_at: nowIso(),
    };
    await db.insertInto("quality_profiles").values(active).execute();
    await runtime.mode.setObserve(true);
    const base = "/api/v1/migration/arr/quality-bases";
    const valid = {
      name: "Reviewed SD",
      allowed: ["SD", "DVD", "Bluray-1080p"],
      cutoff: "Bluray-1080p",
      sizeLimits: { SD: { unit: "MiB/min", min: 0, preferred: 95, max: 100 } },
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: base + "/preview",
          payload: { profiles: [valid] },
        })
      ).statusCode
    ).toBe(401);
    const preview = await app.inject({
      method: "POST",
      url: base + "/preview",
      headers,
      payload: { profiles: [valid] },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const review = preview.json();
    expect(review.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(review.profiles).toEqual([{ ...valid, qualityGroups: null }]);
    const apply = (digest = review.digest) =>
      app.inject({
        method: "POST",
        url: base + "/apply",
        headers,
        payload: { reportId: review.reportId, digest },
      });
    expect((await apply("0".repeat(64))).statusCode).toBe(409);
    expect(await db.selectFrom("quality_profiles").select("name").execute()).toEqual([
      { name: "Active" },
    ]);
    const accepted = await apply();
    expect(accepted.statusCode, accepted.body).toBe(200);
    const result = accepted.json();
    expect(result.restorePointId).toEqual(expect.any(String));
    expect(result.profiles).toEqual([{ id: expect.any(String), name: "Reviewed SD" }]);
    expect((await apply()).json()).toEqual(result);
    const inserted = await db
      .selectFrom("quality_profiles")
      .selectAll()
      .where("id", "=", result.profiles[0].id)
      .executeTakeFirstOrThrow();
    expect(inserted).toMatchObject({
      upgrades_allowed: 0,
      min_format_score: 0,
      cutoff_format_score: null,
      format_scores: "{}",
      cutoff: valid.cutoff,
    });
    expect(JSON.parse(inserted.items)).toEqual(valid.allowed);
    expect(JSON.parse(inserted.size_limits)).toEqual(valid.sizeLimits);
    expect(inserted.created_at > active.created_at).toBe(true);
    expect(
      await db
        .selectFrom("quality_profiles")
        .selectAll()
        .where("id", "=", "active")
        .executeTakeFirstOrThrow()
    ).toMatchObject(active);
    expect(
      await db
        .selectFrom("config_docs")
        .select("id")
        .where("id", "=", result.restorePointId)
        .execute()
    ).toEqual([{ id: result.restorePointId }]);
    expect(await runtime.mode.observeStatus()).toMatchObject({ observe: true });
    for (const table of ["grabs", "import_plans", "file_operations", "outbox"] as const) {
      expect(await db.selectFrom(table).select("id").execute()).toEqual([]);
    }
    const collision = await app.inject({
      method: "POST",
      url: base + "/preview",
      headers,
      payload: { profiles: [{ ...valid, name: "active" }] },
    });
    expect(collision.statusCode).toBe(409);
    const forbiddenFields = await app.inject({
      method: "POST",
      url: base + "/preview",
      headers,
      payload: { profiles: [{ ...valid, formatScores: { mutable: 2 } }] },
    });
    expect(forbiddenFields.statusCode).toBe(400);
    const drift = await app.inject({
      method: "POST",
      url: base + "/preview",
      headers,
      payload: { profiles: [{ ...valid, name: "Conflict after preview" }] },
    });
    expect(drift.statusCode, drift.body).toBe(200);
    await db
      .insertInto("quality_profiles")
      .values({ ...active, id: "concurrent", name: "Conflict after preview" })
      .execute();
    expect(
      (
        await app.inject({
          method: "POST",
          url: base + "/apply",
          headers,
          payload: { reportId: drift.json().reportId, digest: drift.json().digest },
        })
      ).statusCode
    ).toBe(409);
    expect(
      await db
        .selectFrom("quality_profiles")
        .selectAll()
        .where("id", "=", "concurrent")
        .executeTakeFirstOrThrow()
    ).toMatchObject({ cutoff: active.cutoff });
  } finally {
    await app.close();
    await ctx.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
