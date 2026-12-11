import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { sql } from "@mediarr/database";
import type { DomainEvent } from "@mediarr/jobs";
import { normalizeEvent } from "@mediarr/notifications";
import { testDialects } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";

for (const dialect of await testDialects()) {
  async function fixture() {
    const ctx = await dialect.create();
    const db = ctx.handle.db;
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-profile-safety-"));
    const runtime = createRuntime(db, { dataDir: dir });
    const app = await buildApp({
      config: loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: dir,
        MEDIARR_LOG_LEVEL: "fatal",
      }),
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(dir, "no-web"),
    });
    await app.ready();
    await ensureDefaultPolicies(db);
    // Archive writes require explicit current Observe-off authority, not an absent setting.
    await db.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: new Date().toISOString() })
      .onConflict(oc => oc.column("key").doUpdateSet({ value: "0" })).execute();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "profile-safety-test" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    const request = (method: "POST" | "PUT", url: string, payload: object) =>
      app.inject({ method, url: `/api/v1${url}`, payload, headers: { cookie } });
    const created = await request("POST", "/policy/profiles", { name: "Safety profile" });
    expect(created.statusCode, created.body).toBe(201);
    const profile = created.json() as { id: string; updatedAt: string };
    const snapshot = async () => ({
      profiles: await db.selectFrom("quality_profiles").selectAll().orderBy("id").execute(),
      settings: await db.selectFrom("app_settings").selectAll().orderBy("key").execute(),
      events: await db.selectFrom("events").selectAll().orderBy("id").execute(),
    });
    const live: DomainEvent[] = [];
    runtime.events.live.on("event", (event) => live.push(event));
    return {
      db,
      runtime,
      request,
      profile,
      snapshot,
      live,
      cleanup: async () => {
        vi.restoreAllMocks();
        await runtime.stop();
        await app.close();
        await ctx.cleanup();
        const relative = path.relative(path.resolve(tmpdir()), path.resolve(dir));
        if (
          relative.startsWith("..") ||
          path.isAbsolute(relative) ||
          !path.basename(dir).startsWith("mediarr-profile-safety-")
        )
          throw new Error("Unsafe fixture cleanup");
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  for (const operation of ["create", "clone", "update", "archive", "restore"] as const) {
    it(`${dialect.name}: rolls back ${operation} when its audit fails`, async () => {
      const f = await fixture();
      try {
        let revision = f.profile.updatedAt;
        if (operation === "restore") {
          const archived = await f.request("POST", `/policy/profiles/${f.profile.id}/archive`, {
            archived: true,
            expectedUpdatedAt: revision,
          });
          expect(archived.statusCode).toBe(200);
          revision = archived.json().updatedAt;
          f.live.length = 0;
        }
        if (dialect.name === "sqlite") {
          await sql`CREATE TRIGGER profile_audit_failure BEFORE INSERT ON events WHEN NEW.type LIKE 'policy.profile.%' BEGIN SELECT RAISE(ABORT, 'synthetic profile audit failure'); END`.execute(
            f.db
          );
        } else {
          await sql`CREATE FUNCTION profile_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.type LIKE 'policy.profile.%' THEN RAISE EXCEPTION 'synthetic profile audit failure'; END IF; RETURN NEW; END $$`.execute(
            f.db
          );
          await sql`CREATE TRIGGER profile_audit_failure BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION profile_audit_failure()`.execute(
            f.db
          );
        }
        const before = await f.snapshot();
        const response =
          operation === "create" || operation === "clone"
            ? await f.request("POST", "/policy/profiles", {
                name: "Must not survive",
                ...(operation === "clone"
                  ? { cloneFrom: f.profile.id, expectedUpdatedAt: revision }
                  : {}),
              })
            : operation === "update"
              ? await f.request("PUT", `/policy/profiles/${f.profile.id}`, {
                  name: "Must not survive",
                  minFormatScore: 99,
                  expectedUpdatedAt: revision,
                })
              : await f.request("POST", `/policy/profiles/${f.profile.id}/archive`, {
                  archived: operation === "archive",
                  expectedUpdatedAt: revision,
                });
        expect(response.statusCode).toBe(500);
        expect(await f.snapshot()).toEqual(before);
        expect(f.live).toEqual([]);
      } finally {
        await f.cleanup();
      }
    });
  }

  it(`${dialect.name}: rejects current-transaction authority refusal for every profile write`, async () => {
    const f = await fixture();
    try {
      vi.spyOn(f.runtime, "authorizeDatabaseMutation").mockResolvedValue(null);
      const before = await f.snapshot();
      for (const action of [
        () => f.request("POST", "/policy/profiles", { name: "Revoked create" }),
        () =>
          f.request("POST", "/policy/profiles", {
            name: "Revoked clone",
            cloneFrom: f.profile.id,
            expectedUpdatedAt: f.profile.updatedAt,
          }),
        () =>
          f.request("PUT", `/policy/profiles/${f.profile.id}`, {
            name: "Revoked update",
            expectedUpdatedAt: f.profile.updatedAt,
          }),
        () =>
          f.request("POST", `/policy/profiles/${f.profile.id}/archive`, {
            archived: true,
            expectedUpdatedAt: f.profile.updatedAt,
          }),
      ])
        expect.soft((await action()).statusCode).toBe(503);
      expect(await f.snapshot()).toEqual(before);
      expect(f.live).toEqual([]);
    } finally {
      await f.cleanup();
    }
  });

  it(`${dialect.name}: does not record a state-change event for an archive no-op`, async () => {
    const f = await fixture();
    try {
      const before = await f.snapshot();
      const response = await f.request("POST", `/policy/profiles/${f.profile.id}/archive`, {
        archived: false,
        expectedUpdatedAt: f.profile.updatedAt,
      });
      expect(response.statusCode).toBe(200);
      expect(await f.snapshot()).toEqual(before);
      expect(f.live).toEqual([]);
    } finally {
      await f.cleanup();
    }
  });

  it(`${dialect.name}: serializes conflicting profile names`, async () => {
    const f = await fixture();
    try {
      const second = await f.request("POST", "/policy/profiles", { name: "Second safety profile" });
      expect(second.statusCode).toBe(201);
      const other = second.json();
      const results = await Promise.all([
        f.request("PUT", `/policy/profiles/${f.profile.id}`, {
          name: "Same name",
          expectedUpdatedAt: f.profile.updatedAt,
        }),
        f.request("PUT", `/policy/profiles/${other.id}`, {
          name: "same name",
          expectedUpdatedAt: other.updatedAt,
        }),
      ]);
      expect(results.map((result) => result.statusCode).sort()).toEqual([200, 409]);
      const names = await f.db.selectFrom("quality_profiles").select("name").execute();
      expect(names.filter((row) => row.name.toLowerCase() === "same name")).toHaveLength(1);
    } finally {
      await f.cleanup();
    }
  });

  for (const operation of ["create", "clone", "update", "archive", "restore"] as const) {
    it(`${dialect.name}: rechecks current mode immediately before ${operation}`, async () => {
      const f = await fixture();
      try {
        let revision = f.profile.updatedAt;
        if (operation === "restore") {
          const archived = await f.request("POST", `/policy/profiles/${f.profile.id}/archive`, {
            archived: true,
            expectedUpdatedAt: revision,
          });
          expect(archived.statusCode).toBe(200);
          revision = archived.json().updatedAt;
          f.live.length = 0;
        }
        const before = await f.snapshot();
        const authorize = f.runtime.authorizeDatabaseMutation;
        let calls = 0;
        vi.spyOn(f.runtime, "authorizeDatabaseMutation").mockImplementation(async (trx, op) => {
          if (++calls === 2) {
            await trx
              .insertInto("app_settings")
              .values({
                key: "runtime.denyAllSideEffects",
                value: "1",
                updated_at: new Date().toISOString(),
              })
              .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" }))
              .execute();
          }
          return authorize(trx, op);
        });
        const response =
          operation === "create" || operation === "clone"
            ? await f.request("POST", "/policy/profiles", {
                name: "Late denied",
                ...(operation === "clone"
                  ? { cloneFrom: f.profile.id, expectedUpdatedAt: revision }
                  : {}),
              })
            : operation === "update"
              ? await f.request("PUT", `/policy/profiles/${f.profile.id}`, {
                  name: "Late denied",
                  expectedUpdatedAt: revision,
                })
              : await f.request("POST", `/policy/profiles/${f.profile.id}/archive`, {
                  archived: operation === "archive",
                  expectedUpdatedAt: revision,
                });
        expect(response.statusCode, response.body).toBe(503);
        expect(calls).toBe(2);
        expect(await f.snapshot()).toEqual(before);
        expect(f.live).toEqual([]);
      } finally {
        await f.cleanup();
      }
    });

    it(`${dialect.name}: reports committed ${operation} even if a best-effort live listener throws`, async () => {
      const f = await fixture();
      try {
        let revision = f.profile.updatedAt;
        if (operation === "restore") {
          const archived = await f.request("POST", `/policy/profiles/${f.profile.id}/archive`, {
            archived: true,
            expectedUpdatedAt: revision,
          });
          expect(archived.statusCode).toBe(200);
          revision = archived.json().updatedAt;
          f.live.length = 0;
        }
        f.runtime.events.live.on("event", () => {
          throw new Error("synthetic disconnected subscriber");
        });
        const response =
          operation === "create" || operation === "clone"
            ? await f.request("POST", "/policy/profiles", {
                name: "Committed despite listener",
                ...(operation === "clone"
                  ? { cloneFrom: f.profile.id, expectedUpdatedAt: revision }
                  : {}),
              })
            : operation === "update"
              ? await f.request("PUT", `/policy/profiles/${f.profile.id}`, {
                  name: "Committed despite listener",
                  expectedUpdatedAt: revision,
                })
              : await f.request("POST", `/policy/profiles/${f.profile.id}/archive`, {
                  archived: operation === "archive",
                  expectedUpdatedAt: revision,
                });
        expect(response.statusCode, response.body).toBe(
          operation === "create" || operation === "clone" ? 201 : 200
        );
        expect(f.live).toHaveLength(1);
        const event = f.live[0]!;
        const persisted = await f.db
          .selectFrom("events")
          .selectAll()
          .where("id", "=", event.id)
          .executeTakeFirstOrThrow();
        const payload = JSON.parse(persisted.payload);
        expect(payload.actorUserId).toEqual(expect.any(String));
        expect(persisted.correlation_id).toEqual(expect.any(String));
        expect(persisted.type).toBe(
          `policy.profile.${operation === "create" || operation === "clone" ? "created" : operation === "update" ? "updated" : operation === "archive" ? "archived" : "restored"}`
        );
        expect(payload.id).toBe(
          operation === "create" || operation === "clone" ? response.json().id : f.profile.id
        );
        expect(
          await f.db
            .selectFrom("quality_profiles")
            .select("updated_at")
            .where("id", "=", payload.id)
            .executeTakeFirstOrThrow()
        ).toEqual({ updated_at: response.json().updatedAt });
        expect(
          normalizeEvent({
            type: event.type,
            resourceRef: null,
            correlationId: event.correlationId,
            occurredAt: event.occurredAt,
            payload,
          })
        ).toBeNull();
        const archived = await f.db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", `policy.profile.archived:${payload.id}`)
          .executeTakeFirst();
        expect(Boolean(archived)).toBe(operation === "archive");
      } finally {
        await f.cleanup();
      }
    });
  }
}
