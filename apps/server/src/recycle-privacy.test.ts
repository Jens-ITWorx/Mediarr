import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { loadConfig } from "@mediarr/config";
import { registerPrivacyCorrelation } from "@mediarr/jobs";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

let ctx: Awaited<ReturnType<typeof createSqliteTestDb>>;
let app: Awaited<ReturnType<typeof buildApp>>, runtime: ReturnType<typeof createRuntime>;
let dir: string, downloads: string, actorId: string, cookie: string;
const api = (method: "GET" | "POST", payload?: object) =>
  app.inject({
    method,
    url: "/api/v1/operations/undo",
    headers: { cookie },
    ...(payload ? { payload } : {}),
  });
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  dir = await fsp.mkdtemp(path.join(tmpdir(), "mediarr-recycle-privacy-"));
  downloads = path.join(dir, "downloads");
  await fsp.mkdir(downloads);
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: path.join(dir, "config"),
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_DOWNLOAD_ROOTS_JSON: JSON.stringify([downloads]),
  });
  runtime = createRuntime(ctx.handle.db, {
    dataDir: config.dataDir,
    appConfig: config,
    pollMs: 20,
  });
  app = await buildApp({
    config,
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(dir, "no-web"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: randomUUID() + randomUUID() },
  });
  expect(setup.statusCode).toBe(200);
  actorId = setup.json().user.id;
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  await runtime.mode.setObserve(false);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  await runtime.stop();
  await ctx.cleanup();
  expect(path.basename(dir)).toMatch(/^mediarr-recycle-privacy-/);
  await fsp.rm(dir, { recursive: true, force: true });
});
async function seed(scope: "adult" | "public" | "unknown", retainedPlan = false) {
  const id = randomUUID(),
    now = new Date().toISOString(),
    original = path.join(downloads, `${id}.bin`);
  const recycled = path.join(dir, "config", "recycle", "2026-11-02", `${id}.bin`);
  await fsp.mkdir(path.dirname(recycled), { recursive: true });
  await fsp.writeFile(recycled, "own synthetic bytes");
  const stat = await fsp.stat(recycled, { bigint: true });
  await ctx.handle.db
    .insertInto("recycle_items")
    .values({
      id,
      original_path: original,
      recycle_path: recycled,
      size_bytes: Number(stat.size),
      reason: "integrity-orphan-remediation",
      deleted_at: now,
      retention_until: "2099-01-01T00:00:00Z",
      restored_at: null,
      purged_at: null,
    })
    .execute();
  if (scope !== "unknown")
    await ctx.handle.db
      .insertInto("recycle_intents")
      .values({
        id,
        original_path: original,
        recycle_path: recycled,
        expected: JSON.stringify({
          source: {
            deviceId: String(stat.dev),
            inode: String(stat.ino),
            type: "file",
            sizeBytes: Number(stat.size),
            linkCount: Number(stat.nlink),
          },
          privacyScope: scope,
        }),
        sha256: "a".repeat(64),
        reason: "integrity-orphan-remediation",
        created_at: now,
        state: "completed",
      })
      .execute();
  if (retainedPlan)
    await ctx.handle.db
      .insertInto("import_plans")
      .values({
        id,
        status: "completed",
        plan: JSON.stringify({ kind: "integrity-orphan-recycle", version: 1, id, domain: "adult" }),
        correlation_id: "owned-private-fixture",
        created_at: now,
        updated_at: now,
        completed_at: now,
        error: null,
        op_count: 0,
      })
      .execute();
  return { id, original, recycled, selection: { kind: "recycle-item", id } };
}
async function grantAdult() {
  await ctx.handle.db
    .insertInto("app_settings")
    .values({ key: "adult.enabled", value: "1", updated_at: new Date().toISOString() })
    .onConflict((c) => c.column("key").doUpdateSet({ value: "1" }))
    .execute();
  await ctx.handle.db
    .insertInto("user_permissions")
    .values({
      user_id: actorId,
      permission: "adult",
      granted_by: actorId,
      granted_at: new Date().toISOString(),
    })
    .execute();
}
it("hides retained Adult orphan evidence and denies a directly supplied hidden ID", async () => {
  const f = await seed("unknown", true);
  expect((await api("GET")).json().items.some((x: { id: string }) => x.id === f.id)).toBe(false);
  expect((await api("POST", { items: [f.selection] })).statusCode).toBe(404);
  expect(await fsp.readFile(f.recycled, "utf8")).toBe("own synthetic bytes");
});
it("keeps private provenance after plan/job/asset GC and holds unknown orphan provenance even for Adult admins", async () => {
  const f = await seed("unknown", true);
  await registerPrivacyCorrelation(ctx.handle.db, f.id, "adult");
  await ctx.handle.db.deleteFrom("import_plans").where("id", "=", f.id).execute();
  expect((await api("GET")).json().items.some((x: { id: string }) => x.id === f.id)).toBe(false);
  expect((await api("POST", { items: [f.selection] })).statusCode).toBe(404);
  const unknown = await seed("unknown");
  await grantAdult();
  expect((await api("POST", { items: [unknown.selection] })).statusCode).toBe(404);
});
it.each(["public", "adult"] as const)(
  "restores an authorized %s source through the actual fenced Recycler",
  async (scope) => {
    const f = await seed(scope);
    if (scope === "adult") await grantAdult();
    const response = await api("POST", { items: [f.selection] });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().succeeded, response.body).toBe(1);
    expect(await fsp.readFile(f.original, "utf8")).toBe("own synthetic bytes");
  }
);
it.each(["Adult permission", "admin", "Observe"])(
  "rechecks %s revocation after async restore preparation and preserves parked bytes",
  async (revoked) => {
    const f = await seed("adult");
    await grantAdult();
    const mkdir = fsp.mkdir.bind(fsp);
    vi.spyOn(fsp, "mkdir").mockImplementation(async (...args) => {
      if (String(args[0]) === downloads) {
        if (revoked === "Adult permission")
          await ctx.handle.db
            .deleteFrom("user_permissions")
            .where("user_id", "=", actorId)
            .execute();
        else if (revoked === "admin")
          await ctx.handle.db
            .updateTable("users")
            .set({ role: "user" })
            .where("id", "=", actorId)
            .execute();
        else await runtime.mode.setObserve(true);
      }
      return mkdir(...args);
    });
    const response = await api("POST", { items: [f.selection] });
    expect(response.json().succeeded, response.body).toBe(0);
    expect(await fsp.readFile(f.recycled, "utf8")).toBe("own synthetic bytes");
    await expect(fsp.stat(f.original)).rejects.toMatchObject({ code: "ENOENT" });
  }
);
it("preserves Observe denial before restore", async () => {
  const f = await seed("public");
  await runtime.mode.setObserve(true);
  expect((await api("POST", { items: [f.selection] })).statusCode).toBe(503);
  expect(await fsp.readFile(f.recycled, "utf8")).toBe("own synthetic bytes");
});

it.each(["reason", "witness"])(
  "applies the same privacy predicate to legacy %s evidence on list and direct restore",
  async (evidence) => {
    const f = await seed("public");
    if (evidence === "reason")
      await ctx.handle.db
        .updateTable("recycle_items")
        .set({ reason: "adult-scene:retained-private-identity" })
        .where("id", "=", f.id)
        .execute();
    else {
      const intent = await ctx.handle.db
        .selectFrom("recycle_intents")
        .select("expected")
        .where("id", "=", f.id)
        .executeTakeFirstOrThrow();
      await ctx.handle.db
        .updateTable("recycle_intents")
        .set({
          expected: JSON.stringify({
            ...JSON.parse(intent.expected),
            targetWitness: {
              kind: "attachment",
              domain: "adult-scene",
              identityId: randomUUID(),
              fileAssetId: randomUUID(),
            },
          }),
        })
        .where("id", "=", f.id)
        .execute();
    }
    expect((await api("GET")).json().items.some((x: { id: string }) => x.id === f.id)).toBe(false);
    expect((await api("POST", { items: [f.selection] })).statusCode).toBe(404);
    expect(await fsp.readFile(f.recycled, "utf8")).toBe("own synthetic bytes");
  }
);

it("does not expose or select private config-change history through the Undo API", async () => {
  const id = randomUUID(),
    now = new Date().toISOString();
  await ctx.handle.db
    .insertInto("config_changes")
    .values({
      id,
      area: "private-fixture",
      actor: actorId,
      before: JSON.stringify({ resource: "adult-movie:fixture" }),
      after: "{}",
      reason: "retained scope",
      config_version: 1,
      rollback: null,
      status: "applied",
      created_at: now,
      applied_at: now,
    })
    .execute();
  expect((await api("GET")).json().items.some((x: { id: string }) => x.id === id)).toBe(false);
  expect((await api("POST", { items: [{ kind: "config-change", id }] })).statusCode).toBe(404);
});
