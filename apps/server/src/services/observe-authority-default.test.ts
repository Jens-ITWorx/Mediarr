import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { migrateToLatest, type Db } from "@mediarr/database";
import { EffectBroker } from "@mediarr/effects";
import { currentAdminDatabaseWrite } from "./currentAdminDatabaseWrite.js";
import { MutationGuard, RuntimeModeService } from "./operations.js";
import { createUser } from "./users.js";
import { createSession, SESSION_COOKIE, validateSession } from "./sessions.js";

const key = "runtime.denyAllSideEffects";

async function fixture(db: Db) {
  const user = await createUser(db, { username: "authority-admin", password: "disposable-authority-password", role: "admin" });
  const session = await createSession(db, user.id, {});
  const app = Fastify();
  await app.register(cookie, { secret: "disposable-authority-cookie-secret" });
  app.decorateRequest("sessionUser", null);
  app.addHook("preHandler", async request => {
    const signed = request.cookies[SESSION_COOKIE];
    const token = signed ? request.unsignCookie(signed) : null;
    request.sessionUser = token?.valid ? (await validateSession(db, token.value))?.user ?? null : null;
  });
  let deleteDuringWrite = false;
  const runtime = {
    authorizeDatabaseMutation: async (trx: Db, operation: string) =>
      new EffectBroker(new MutationGuard(new RuntimeModeService(trx), async () =>
        (await trx.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirst())?.value === "1"
      )).require("DB_MUTATE", operation),
  };
  app.post("/write", async request => {
    const authorize = currentAdminDatabaseWrite(request, runtime, "test.observe-authority");
    await db.transaction().execute(async trx => {
      await authorize(trx);
      await trx.insertInto("app_settings").values({ key: `test.authority.${randomUUID()}`, value: "committed", updated_at: new Date().toISOString() }).execute();
      if (deleteDuringWrite) await trx.deleteFrom("app_settings").where("key", "=", key).execute();
      await authorize(trx);
    });
    return { ok: true };
  });
  await app.ready();
  const headers = { cookie: `${SESSION_COOKIE}=${encodeURIComponent(app.signCookie(session.token))}` };
  return {
    app,
    write: () => app.inject({ method: "POST", url: "/write", headers }),
    deleteDuringWrite: () => { deleteDuringWrite = true; },
    committed: () => db.selectFrom("app_settings").select("key").where("key", "like", "test.authority.%").execute(),
  };
}

describe.each(await testDialects())("canonical Observe authority default [$name]", ({ create }) => {
  it("allows the initialized default but keeps Observe, invalid and later-deleted flags closed", async () => {
    const ctx = await create();
    const test = await fixture(ctx.handle.db);
    try {
      expect((await test.write()).statusCode).toBe(200);
      for (const value of ["1", "unknown", ""]) {
        await ctx.handle.db.updateTable("app_settings").set({ value }).where("key", "=", key).execute();
        const result = await test.write();
        expect([403, 503]).toContain(result.statusCode);
      }
      await ctx.handle.db.deleteFrom("app_settings").where("key", "=", key).execute();
      await migrateToLatest(ctx.handle.db);
      expect([403, 503]).toContain((await test.write()).statusCode);
      expect(await test.committed()).toHaveLength(1);
      expect(await ctx.handle.db.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirst()).toBeUndefined();
    } finally { await test.app.close(); await ctx.cleanup(); }
  });

  it("rolls back an owning mutation when the flag disappears between its two authority proofs", async () => {
    const ctx = await create();
    const test = await fixture(ctx.handle.db);
    try {
      test.deleteDuringWrite();
      expect([403, 503]).toContain((await test.write()).statusCode);
      expect(await test.committed()).toEqual([]);
      expect(await ctx.handle.db.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirst()).toEqual({ value: "0" });
    } finally { await test.app.close(); await ctx.cleanup(); }
  });
});
