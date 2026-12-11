import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { profileArchiveReceiptSchema } from "@mediarr/contracts/requests/profileArchive";
import { loadConfig } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import { RepresentationProfileRepository } from "@mediarr/domain";
import { AcquisitionDelays } from "@mediarr/acquisition";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies, loadPolicyById } from "./services/policy.js";

type Profile = {
  id: string;
  name: string;
  updatedAt: string;
  archivedAt: string | null;
  isDefault: boolean;
};
for (const dialect of await testDialects())
  describe(`Quality profile archive [${dialect.name}]`, () => {
    let app: Awaited<ReturnType<typeof buildApp>>;
    let runtime: ReturnType<typeof createRuntime>;
    let db: Awaited<ReturnType<typeof dialect.create>>["handle"]["db"];
    let cleanup: () => Promise<void>;
    let dir: string;
    let cookie: string;
    beforeAll(async () => {
      const ctx = await dialect.create();
      db = ctx.handle.db;
      cleanup = ctx.cleanup;
      dir = mkdtempSync(path.join(tmpdir(), "mediarr-profile-archive-"));
      runtime = createRuntime(db, { dataDir: dir });
      app = await buildApp({
        config: loadConfig({
          MEDIARR_ENV: "test",
          MEDIARR_DATA_DIR: dir,
          MEDIARR_LOG_LEVEL: "error",
        }),
        dbHandle: ctx.handle,
        runtime,
        webDistDir: path.join(dir, "no-web"),
      });
      await app.ready();
      await ensureDefaultPolicies(db);
      // The fixture explicitly opts out of Observe; missing authority state is not permission.
      await db.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: new Date().toISOString() })
        .onConflict(oc => oc.column("key").doUpdateSet({ value: "0" })).execute();
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" },
      });
      cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    });
    afterAll(async () => {
      await runtime.stop();
      await app.close();
      await cleanup();
      const relative = path.relative(path.resolve(tmpdir()), path.resolve(dir));
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative) || !path.basename(dir).startsWith("mediarr-profile-archive-"))
        throw new Error("Unsafe fixture cleanup");
      rmSync(dir, { recursive: true, force: true });
    });
    const request = (method: "GET" | "POST" | "PUT", suffix: string, payload?: object) =>
      app.inject({
        method,
        url: `/api/v1/policy/profiles${suffix}`,
        headers: { cookie },
        ...(payload ? { payload } : {}),
      });
    const list = async (): Promise<Profile[]> => {
      const response = await request("GET", "");
      expect(response.statusCode).toBe(200);
      return response.json().profiles;
    };
    const create = async (name: string): Promise<Profile> => {
      const response = await request("POST", "", { name });
      expect(response.statusCode, response.body).toBe(201);
      return (await list()).find((p) => p.id === response.json().id)!;
    };
    const archive = (profile: Profile, archived: boolean) =>
      request("POST", `/${profile.id}/archive`, { archived, expectedUpdatedAt: profile.updatedAt });

    it("archives and restores durably without changing assigned policy, delayed work or cloned state", async () => {
      const profile = await create("Assigned archive fixture");
      const policy = await loadPolicyById(db, profile.id);
      const assignment = await new RepresentationProfileRepository(db).create({
        name: "Archive assignment",
        domain: "movie",
        slots: [
          {
            key: "default",
            label: "Main",
            qualityProfileId: profile.id,
            rootFolderId: null,
            clientTag: null,
            required: true,
          },
        ],
      });
      const delay = await new AcquisitionDelays(db).defer(
        { resourceRef: "movie:archive-fixture" },
        policy,
        new Date(Date.now() + 60000).toISOString(),
        "archive-fixture"
      );
      const queuedBefore = await db
        .selectFrom("acquisition_delays")
        .selectAll()
        .where("id", "=", delay)
        .executeTakeFirstOrThrow();
      const result = await archive(profile, true);
      expect(result.statusCode, result.body).toBe(200);
      const archived = (await list()).find((p) => p.id === profile.id)!;
      expect(archived.archivedAt).toBe(result.json().archivedAt);
      expect(Date.parse(archived.updatedAt)).toBeGreaterThan(Date.parse(profile.updatedAt));
      expect(await loadPolicyById(db, profile.id)).toEqual(policy);
      expect(
        (
          await db
            .selectFrom("representation_profiles")
            .select("slots")
            .where("id", "=", assignment)
            .executeTakeFirstOrThrow()
        ).slots
      ).toContain(profile.id);
      expect(
        await db
          .selectFrom("acquisition_delays")
          .selectAll()
          .where("id", "=", delay)
          .executeTakeFirstOrThrow()
      ).toEqual(queuedBefore);
      const clone = await request("POST", "", {
        name: "Archived source clone",
        cloneFrom: profile.id,
        expectedUpdatedAt: archived.updatedAt,
      });
      expect(clone.statusCode, clone.body).toBe(201);
      expect((await list()).find((p) => p.id === clone.json().id)?.archivedAt).toBeNull();
      const restored = await archive(archived, false);
      expect(restored.statusCode).toBe(200);
      expect(restored.json().archivedAt).toBeNull();
      expect(Date.parse(restored.json().updatedAt)).toBeGreaterThan(Date.parse(archived.updatedAt));
      expect((await list()).find((p) => p.id === profile.id)?.archivedAt).toBeNull();
      expect(await loadPolicyById(db, profile.id)).toEqual(policy);
    });

    it("refuses every possible default including creation-time ties", async () => {
      const first = (await list()).find((p) => p.isDefault)!;
      expect((await archive(first, true)).statusCode).toBe(409);
      const tied = await create("Tied default");
      const original = await db
        .selectFrom("quality_profiles")
        .select("created_at")
        .where("id", "=", first.id)
        .executeTakeFirstOrThrow();
      await db
        .updateTable("quality_profiles")
        .set({ created_at: original.created_at })
        .where("id", "=", tied.id)
        .execute();
      expect((await list()).find((p) => p.id === tied.id)?.isDefault).toBe(true);
      expect((await request("GET", `/${tied.id}/references`)).json().isDefault).toBe(true);
      expect((await archive(tied, true)).statusCode).toBe(409);
    });

    it("fences stale archive, restore and edit requests including concurrent mutations", async () => {
      const profile = await create("Archive CAS");
      const [archived, edited] = await Promise.all([
        archive(profile, true),
        request("PUT", `/${profile.id}`, {
          name: "Archive CAS edited",
          expectedUpdatedAt: profile.updatedAt,
        }),
      ]);
      expect([archived.statusCode, edited.statusCode].sort()).toEqual([200, 409]);
      expect((await archive(profile, false)).statusCode).toBe(409);
      const fresh = (await list()).find((p) => p.id === profile.id)!;
      const restore = await archive(fresh, false);
      expect(restore.statusCode).toBe(200);
      const current = (await list()).find((p) => p.id === profile.id)!;
      const noop = await archive(current, false);
      expect(noop.statusCode).toBe(200);
      expect(noop.json().updatedAt).toBe(current.updatedAt);
    });

    it("keeps archive and edit revisions increasing even when the stored clock is ahead", async () => {
      const profile = await create("Future revision");
      const future = new Date(Date.now() + 86400000).toISOString();
      await db
        .updateTable("quality_profiles")
        .set({ updated_at: future })
        .where("id", "=", profile.id)
        .execute();
      const archived = await archive({ ...profile, updatedAt: future }, true);
      expect(archived.statusCode, archived.body).toBe(200);
      expect(Date.parse(archived.json().updatedAt)).toBeGreaterThan(Date.parse(future));
      const edited = await request("PUT", `/${profile.id}`, {
        name: "Future revision edited",
        expectedUpdatedAt: archived.json().updatedAt,
      });
      expect(edited.statusCode, edited.body).toBe(200);
      const current = (await list()).find((p) => p.id === profile.id)!;
      expect(Date.parse(current.updatedAt)).toBeGreaterThan(Date.parse(archived.json().updatedAt));
      expect(current.archivedAt).toBe(archived.json().archivedAt);
      expect(
        (await archive({ ...profile, updatedAt: archived.json().updatedAt }, false)).statusCode
      ).toBe(409);
      const restored = await archive(current, false);
      expect(restored.statusCode).toBe(200);
      expect(Date.parse(restored.json().updatedAt)).toBeGreaterThan(Date.parse(current.updatedAt));
      await db
        .updateTable("quality_profiles")
        .set({ updated_at: "malformed" })
        .where("id", "=", profile.id)
        .execute();
      expect((await request("PUT", `/${profile.id}`, { upgradesAllowed: false })).statusCode).toBe(
        409
      );
      expect(
        (
          await db
            .selectFrom("quality_profiles")
            .select("name")
            .where("id", "=", profile.id)
            .executeTakeFirstOrThrow()
        ).name
      ).toBe("Future revision edited");
    });

    it("records exact reviewed receipts, replays the original result and refuses operation reuse", async () => {
      const profile = await create("Reviewed archive receipt");
      const body = { archived: true, expectedUpdatedAt: profile.updatedAt, operationId: randomUUID() };
      const first = await request("POST", `/${profile.id}/archive`, body);
      expect(first.statusCode, first.body).toBe(200);
      const receipt = profileArchiveReceiptSchema.parse(first.json());
      expect(receipt).toMatchObject({ id: profile.id, archived: true, reviewedUpdatedAt: profile.updatedAt, operationId: body.operationId });
      const current = (await list()).find(row => row.id === profile.id)!;
      expect((await archive(current, false)).statusCode).toBe(200);
      const replay = await request("POST", `/${profile.id}/archive`, body);
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json()).toEqual(receipt);
      expect((await list()).find(row => row.id === profile.id)?.archivedAt).toBeNull();
      expect((await request("POST", `/${profile.id}/archive`, { ...body, archived: false })).statusCode).toBe(409);
      expect(await db.selectFrom("events").select("id").where("type", "=", "policy.profile.archive.applied")
        .where("correlation_id", "=", `profile-archive:${profile.id}:${body.operationId}`).execute()).toHaveLength(1);
    });

    it("durably acknowledges a reviewed no-op without changing the profile revision", async () => {
      const profile = await create("Reviewed restore no-op");
      const body = { archived: false, expectedUpdatedAt: profile.updatedAt, operationId: randomUUID() };
      const result = await request("POST", `/${profile.id}/archive`, body);
      expect(result.statusCode, result.body).toBe(200);
      expect(profileArchiveReceiptSchema.parse(result.json())).toMatchObject({ id: profile.id, updatedAt: profile.updatedAt, archivedAt: null });
      expect((await request("POST", `/${profile.id}/archive`, body)).json()).toEqual(result.json());
    });

    for (const grantNumber of [1, 2]) it(`rechecks the signed administrator at authority grant ${grantNumber} and rolls back`, async () => {
      const profile = await create(`Current archive actor ${grantNumber}`);
      const before = await db.selectFrom("quality_profiles").selectAll().where("id", "=", profile.id).executeTakeFirstOrThrow();
      const authorize = runtime.authorizeDatabaseMutation;
      let calls = 0;
      const spy = vi.spyOn(runtime, "authorizeDatabaseMutation").mockImplementation(async (trx, operation) => {
        if (++calls === grantNumber) await trx.updateTable("users").set({ role: "user" }).where("username", "=", "admin").execute();
        return authorize(trx, operation);
      });
      try {
        const result = await request("POST", `/${profile.id}/archive`, { archived: true, expectedUpdatedAt: profile.updatedAt, operationId: randomUUID() });
        expect(result.statusCode, result.body).toBe(403);
        expect(calls).toBe(grantNumber);
        expect(await db.selectFrom("quality_profiles").selectAll().where("id", "=", profile.id).executeTakeFirstOrThrow()).toEqual(before);
        expect((await db.selectFrom("users").select("role").where("username", "=", "admin").executeTakeFirstOrThrow()).role).toBe("admin");
        expect(await db.selectFrom("app_settings").select("key").where("key", "=", `policy.profile.archived:${profile.id}`).execute()).toEqual([]);
        expect(await db.selectFrom("events").select("id").where("resource_ref", "=", `quality-profile:${profile.id}`).execute()).toEqual([]);
      } finally { spy.mockRestore(); }
    });

    if (dialect.name === "postgres") it("refuses a contested current-actor lock instead of archiving under stale authority", async () => {
      const profile = await create("Contested archive authority");
      await db.transaction().execute(async trx => {
        await trx.selectFrom("users").select("id").where("username", "=", "admin").forUpdate().executeTakeFirstOrThrow();
        const result = await archive(profile, true);
        expect(result.statusCode, result.body).toBe(409);
      });
      expect((await list()).find(row => row.id === profile.id)?.archivedAt).toBeNull();
    });

    it("refuses missing stored Observe authority without archiving", async () => {
      const profile = await create("Missing archive authority");
      await db.deleteFrom("app_settings").where("key", "=", "runtime.denyAllSideEffects").execute();
      try {
        const result = await archive(profile, true);
        expect([403, 503]).toContain(result.statusCode);
        expect((await list()).find(row => row.id === profile.id)?.archivedAt).toBeNull();
      } finally {
        await db.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: new Date().toISOString() }).execute();
      }
    });

    it("denies unauthenticated, nonadmin and Observe writes while retaining readable archive status", async () => {
      const profile = await create("Denied archive");
      const payload = { archived: true, expectedUpdatedAt: profile.updatedAt };
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/v1/policy/profiles/${profile.id}/archive`,
            payload,
          })
        ).statusCode
      ).toBe(401);
      await db.updateTable("users").set({ role: "user" }).where("username", "=", "admin").execute();
      try {
        expect((await archive(profile, true)).statusCode).toBe(403);
      } finally {
        await db
          .updateTable("users")
          .set({ role: "admin" })
          .where("username", "=", "admin")
          .execute();
      }
      expect(
        (
          await app.inject({
            method: "PUT",
            url: "/api/v1/operations/observe",
            headers: { cookie },
            payload: { enabled: true },
          })
        ).statusCode
      ).toBe(200);
      try {
        expect((await archive(profile, true)).statusCode).toBe(503);
        expect((await list()).find((p) => p.id === profile.id)?.archivedAt).toBeNull();
      } finally {
        await app.inject({
          method: "PUT",
          url: "/api/v1/operations/observe",
          headers: { cookie },
          payload: { enabled: false },
        });
      }
    });
  });
