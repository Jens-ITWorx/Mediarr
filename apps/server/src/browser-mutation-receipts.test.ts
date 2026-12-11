import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import { describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso, sql, type Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { registerAuth, requireAdmin } from "./plugins/auth.js";
import { registerErrorHandling } from "./plugins/errors.js";
import { registerEffectGuard } from "./plugins/effectGuard.js";
import { registerBrowserMutationReceipts } from "./plugins/browserMutationReceipts.js";
import { createSession } from "./services/sessions.js";

const fixtureSigner = "synthetic-browser-mutation-receipt-cookie-fixture";
const deferred = () => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};
async function fixture(
  options: {
    failure?: boolean;
    secret?: boolean;
    hold?: ReturnType<typeof deferred>;
    db?: (db: Db) => Db;
  } = {}
) {
  const context = await createSqliteTestDb(),
    db = context.handle.db;
  const actor = randomUUID(),
    at = nowIso();
  await db
    .insertInto("users")
    .values({
      id: actor,
      username: actor,
      password_hash: "synthetic-unusable-password-hash",
      role: "admin",
      created_at: at,
      updated_at: at,
      disabled_at: null,
    })
    .execute();
  const session = await createSession(db, actor, {});
  let effects = 0;
  const entered = deferred();
  const build = async () => {
    const app = Fastify({ logger: false });
    await app.register(cookie, { secret: fixtureSigner });
    registerErrorHandling(app, { spaFallback: false });
    registerAuth(app, db);
    registerEffectGuard(app, db);
    registerBrowserMutationReceipts(app, options.db?.(db) ?? db);
    app.post("/api/v1/movies", async (req) => {
      requireAdmin(req);
      effects++;
      entered.release();
      await options.hold?.promise;
      if (options.failure)
        throw new AppError(ErrorCode.INTERNAL, "Synthetic post-effect failure", 503);
      return options.secret
        ? { nested: { apiKey: "synthetic-secret-not-for-receipts" } }
        : { id: `created-${effects}`, accepted: req.body };
    });
    await app.ready();
    return app;
  };
  let app = await build();
  const signed = () => `mediarr_session=${encodeURIComponent(app.signCookie(session.token))}`;
  const key = randomUUID();
  const send = (payload: unknown = { title: "Fixture" }, requestKey = key) =>
    app.inject({
      method: "POST",
      url: "/api/v1/movies",
      headers: { cookie: signed(), "idempotency-key": requestKey },
      payload: payload as Record<string, unknown>,
    });
  return {
    db,
    actor,
    key,
    entered,
    send,
    effects: () => effects,
    restart: async () => {
      await app.close();
      app = await build();
    },
    close: async () => {
      options.hold?.release();
      await app.close();
      await context.cleanup();
    },
  };
}

describe("durable browser mutation receipts", () => {
  it("admits one simultaneous effect and replays its exact result after server replacement", async () => {
    const hold = deferred(),
      f = await fixture({ hold });
    try {
      const first = f.send();
      await f.entered.promise;
      const duplicate = await f.send();
      expect(duplicate.statusCode).toBe(409);
      expect(f.effects()).toBe(1);
      hold.release();
      const accepted = await first;
      expect(accepted.statusCode).toBe(200);
      await f.restart();
      const replay = await f.send();
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toEqual(accepted.json());
      expect(replay.headers["x-mediarr-request-state"]).toBe("replayed");
      expect(f.effects()).toBe(1);
    } finally {
      await f.close();
    }
  });
  it("rejects a key reused for different input; a separately acknowledged intent may execute", async () => {
    const f = await fixture();
    try {
      expect((await f.send()).statusCode).toBe(200);
      expect((await f.send({ title: "Changed" })).statusCode).toBe(409);
      expect(f.effects()).toBe(1);
      expect((await f.send({ title: "Changed" }, randomUUID())).statusCode).toBe(200);
      expect(f.effects()).toBe(2);
    } finally {
      await f.close();
    }
  });
  it("runs current admin and Observe gates before replay, including handler-only authorization", async () => {
    const f = await fixture();
    try {
      expect((await f.send()).statusCode).toBe(200);
      await f.db.updateTable("users").set({ role: "operator" }).where("id", "=", f.actor).execute();
      expect((await f.send()).statusCode).toBe(403);
      expect(f.effects()).toBe(1);
      await f.db.updateTable("users").set({ role: "admin" }).where("id", "=", f.actor).execute();
      await f.db
        .insertInto("app_settings")
        .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
        .onConflict((oc) => oc.column("key").doUpdateSet({
          value: (eb) => eb.ref("excluded.value"),
          updated_at: (eb) => eb.ref("excluded.updated_at"),
        }))
        .execute();
      expect((await f.send()).statusCode).toBe(503);
      expect(f.effects()).toBe(1);
    } finally {
      await f.close();
    }
  });
  it("rejects replay after Adult permission changes without revealing the old response", async () => {
    const f = await fixture();
    try {
      await f.db
        .insertInto("app_settings")
        .values({ key: "adult.enabled", value: "1", updated_at: nowIso() })
        .execute();
      await f.db
        .insertInto("user_permissions")
        .values({ user_id: f.actor, permission: "adult", granted_by: null, granted_at: nowIso() })
        .execute();
      expect((await f.send()).statusCode).toBe(200);
      await f.db.deleteFrom("user_permissions").where("user_id", "=", f.actor).execute();
      const denied = await f.send();
      expect(denied.statusCode).toBe(409);
      expect(denied.body).not.toContain("created-1");
      expect(f.effects()).toBe(1);
    } finally {
      await f.close();
    }
  });
  it("never repeats a post-effect failure", async () => {
    const f = await fixture({ failure: true });
    try {
      expect((await f.send()).statusCode).toBe(503);
      const retry = await f.send();
      expect(retry.statusCode).toBe(409);
      expect(retry.json().details.reason).toBe("REQUEST_OUTCOME_UNKNOWN");
      expect(f.effects()).toBe(1);
    } finally {
      await f.close();
    }
  });
  it("does not persist secret-bearing response fields", async () => {
    const f = await fixture({ secret: true });
    try {
      expect((await f.send()).statusCode).toBe(200);
      const row = (
        await sql<{
          response_json: string | null;
        }>`select response_json from browser_mutation_receipts`.execute(f.db)
      ).rows[0];
      expect(row?.response_json).toBeNull();
      expect((await f.send()).statusCode).toBe(409);
      expect(f.effects()).toBe(1);
    } finally {
      await f.close();
    }
  });
  it("reports unknown outcome when completion persistence fails and retains the durable claim", async () => {
    let fail = true;
    const f = await fixture({
      db: (db) =>
        db.withPlugin({
          transformQuery: ({ node }) => {
            if (
              fail &&
              node.kind === "RawNode" &&
              (node as { sqlFragments: readonly string[] }).sqlFragments.some((fragment) =>
                fragment.includes("update browser_mutation_receipts")
              )
            ) {
              fail = false;
              throw new Error("Synthetic completion storage outage");
            }
            return node;
          },
          transformResult: async ({ result }) => result,
        }),
    });
    try {
      const first = await f.send();
      expect(first.statusCode).toBe(409);
      expect(first.json().details.reason).toBe("REQUEST_OUTCOME_UNKNOWN");
      expect((await f.send()).statusCode).toBe(409);
      expect(f.effects()).toBe(1);
    } finally {
      await f.close();
    }
  });
});
