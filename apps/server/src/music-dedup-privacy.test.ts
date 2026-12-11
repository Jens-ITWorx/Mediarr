import { randomUUID, createHash } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import Fastify, { type FastifyRequest } from "fastify";
import { validatorCompiler, serializerCompiler } from "fastify-type-provider-zod";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { registerPrivacyCorrelation, JobEngine } from "@mediarr/jobs";
import type { Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";
import { registerMusicDeduplicationRoutes } from "./routes/musicDeduplication.js";

let ctx: Awaited<ReturnType<typeof createSqliteTestDb>>,
  app: ReturnType<typeof Fastify>,
  dir: string,
  root: string,
  actor: string;
const enqueue = vi.fn(async () => randomUUID());
const enqueueInTransaction = vi.fn(async (...args: unknown[]) => {
  void args;
  return { id: randomUUID(), disposition: "queued" as const };
});
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  dir = await fsp.mkdtemp(path.join(tmpdir(), "mediarr-music-private-"));
  root = path.join(dir, "music");
  await fsp.mkdir(root);
  actor = (
    await createUser(ctx.handle.db, {
      username: "admin",
      password: randomUUID() + randomUUID(),
      role: "admin",
    })
  ).id;
  enqueue.mockClear();
  enqueueInTransaction.mockClear();
  app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.addHook("preHandler", async (req: FastifyRequest) => {
    req.sessionUser = { id: actor, username: "admin", role: "admin", permissions: [] };
  });
  registerMusicDeduplicationRoutes(app, ctx.handle.db, {
    workbench: {
      roots: () => [
        { id: "library:music", kind: "library", domain: "music", path: root, writable: true },
      ],
    },
    engine: { enqueue, enqueueInTransaction },
    mode: { observeStatus: async () => ({ observe: false }) },
    privateCorrelations: { remember: vi.fn() },
  } as unknown as Runtime);
  await app.ready();
});
afterEach(async () => {
  await app.close();
  await ctx.cleanup();
  expect(path.basename(dir)).toMatch(/^mediarr-music-private-/);
  await fsp.rm(dir, { recursive: true, force: true });
});
async function seed(privateScope: boolean) {
  const id = randomUUID(),
    now = new Date().toISOString();
  const canonical = path.join(root, `${id}-A.flac`),
    duplicate = path.join(root, `${id}-B.flac`);
  await fsp.writeFile(canonical, "own synthetic bytes");
  await fsp.writeFile(duplicate, "own synthetic bytes");
  const member = async (file: string) => {
    const stat = await fsp.stat(file, { bigint: true });
    return {
      assetId: randomUUID(),
      path: file,
      identity: {
        deviceId: String(stat.dev),
        inode: String(stat.ino),
        type: "file",
        sizeBytes: Number(stat.size),
        linkCount: Number(stat.nlink),
        mode: Number(stat.mode),
        uid: String(stat.uid),
        gid: String(stat.gid),
      },
    };
  };
  const plan = {
    kind: "music-dedup",
    version: 1,
    id,
    root,
    canonical: await member(canonical),
    duplicate: await member(duplicate),
    sha256: createHash("sha256").update("own synthetic bytes").digest("hex"),
    stagePath: path.join(root, `${id}.stage`),
    backupPath: path.join(root, `${id}.backup`),
    revision: "a".repeat(64),
  };
  const correlation = randomUUID();
  await ctx.handle.db
    .insertInto("import_plans")
    .values({
      id,
      status: "planned",
      plan: JSON.stringify(plan),
      correlation_id: correlation,
      created_at: now,
      updated_at: now,
      completed_at: null,
      error: null,
      op_count: 0,
    })
    .execute();
  if (privateScope) {
    await registerPrivacyCorrelation(ctx.handle.db, id, "adult");
    await registerPrivacyCorrelation(ctx.handle.db, correlation, "adult");
  }
  return plan;
}
it("omits permanently private duplicate child journals from the global Music list after association GC", async () => {
  const hidden = await seed(true),
    visible = await seed(false);
  const response = await app.inject({ url: "/music/deduplication" });
  expect(response.statusCode).toBe(200);
  expect(response.json().plans.map((p: { id: string }) => p.id)).toEqual([visible.id]);
  expect(response.body).not.toContain(hidden.duplicate.path);
});
it.each(["execute", "finalize"])(
  "refuses a directly supplied private %s child journal before enqueue",
  async (action) => {
    const hidden = await seed(true);
    const response = await app.inject({
      method: "POST",
      url: `/music/deduplication/plans/${hidden.id}/${action}`,
      payload: { revision: hidden.revision },
    });
    expect(response.statusCode, response.body).toBe(404);
    expect(enqueue).not.toHaveBeenCalled();
    expect(enqueueInTransaction).not.toHaveBeenCalled();
    expect(await fsp.readFile(hidden.duplicate.path, "utf8")).toBe("own synthetic bytes");
  }
);

it.each([false, true])(
  "admits an authorized native Music plan and binds the actual requester (private=%s)",
  async (privateScope) => {
    const plan = await seed(privateScope);
    if (privateScope) {
      await ctx.handle.db
        .insertInto("app_settings")
        .values({ key: "adult.enabled", value: "1", updated_at: new Date().toISOString() })
        .onConflict((c) => c.column("key").doUpdateSet({ value: "1" }))
        .execute();
      await ctx.handle.db
        .insertInto("user_permissions")
        .values({
          user_id: actor,
          permission: "adult",
          granted_by: actor,
          granted_at: new Date().toISOString(),
        })
        .execute();
    }
    const response = await app.inject({
      method: "POST",
      url: `/music/deduplication/plans/${plan.id}/execute`,
      payload: { revision: plan.revision },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(enqueueInTransaction).toHaveBeenCalledOnce();
    expect(enqueueInTransaction.mock.calls[0]![2]).toMatchObject({
      planId: plan.id,
      requestedBy: actor,
    });
  }
);

it("never routes an integrity child journal through the global Music executor even when public", async () => {
  const plan = await seed(false);
  await ctx.handle.db
    .updateTable("import_plans")
    .set({
      correlation_id: `integrity-duplicate-remediation:${randomUUID()}:${plan.duplicate.assetId}`,
    })
    .where("id", "=", plan.id)
    .execute();
  expect((await app.inject({ url: "/music/deduplication" })).json().plans).toEqual([]);
  const response = await app.inject({
    method: "POST",
    url: `/music/deduplication/plans/${plan.id}/finalize`,
    payload: { revision: plan.revision },
  });
  expect(response.statusCode).toBe(404);
  expect(enqueueInTransaction).not.toHaveBeenCalled();
});

it("keeps a completed scan hidden by its permanent job/correlation marker after associations disappear", async () => {
  const engine = new JobEngine(ctx.handle.db);
  const id = await engine.enqueue(
    "music.dedup-scan",
    { requestedBy: actor },
    { correlationId: "req-owned-private" }
  );
  const report = {
    root,
    checked: 1,
    complete: true,
    nextAfter: null,
    candidates: [],
    skipped: [
      { assetId: randomUUID(), path: path.join(root, "private-canary.flac"), reason: "owned" },
    ],
    groups: [],
  };
  await ctx.handle.db
    .updateTable("jobs")
    .set({ status: "succeeded", result: JSON.stringify(report) })
    .where("id", "=", id)
    .execute();
  await registerPrivacyCorrelation(ctx.handle.db, id, "adult");
  await registerPrivacyCorrelation(ctx.handle.db, "req-owned-private", "adult");
  const response = await app.inject({ url: "/music/deduplication" });
  expect(response.statusCode).toBe(200);
  expect(response.json().scan).toBeNull();
  expect(response.body).not.toContain("private-canary");
});

it("rechecks the current administrator rather than a stale request role", async () => {
  await ctx.handle.db.updateTable("users").set({ role: "user" }).where("id", "=", actor).execute();
  expect((await app.inject({ url: "/music/deduplication" })).statusCode).toBe(403);
});
