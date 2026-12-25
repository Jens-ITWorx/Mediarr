import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import { AcquisitionDelays } from "@mediarr/acquisition";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies, loadDefaultPolicy, loadPolicyById } from "./services/policy.js";

for (const dialect of await testDialects())
  describe(`Delay profile API [${dialect.name}]`, () => {
    let cleanup: () => Promise<void>;
    let app: Awaited<ReturnType<typeof buildApp>>;
    let runtime: ReturnType<typeof createRuntime>;
    let db: Awaited<ReturnType<typeof dialect.create>>["handle"]["db"];
    let cookie: string;
    let tmp: string;
    beforeAll(async () => {
      tmp = mkdtempSync(path.join(tmpdir(), "mediarr-delay-api-"));
      const ctx = await dialect.create();
      db = ctx.handle.db;
      cleanup = ctx.cleanup;
      runtime = createRuntime(db, { dataDir: tmp });
      app = await buildApp({
        config: loadConfig({
          MEDIARR_ENV: "test",
          MEDIARR_DATA_DIR: tmp,
          MEDIARR_LOG_LEVEL: "error",
        }),
        dbHandle: ctx.handle,
        runtime,
        webDistDir: path.join(tmp, "no-dist"),
      });
      await app.ready();
      await ensureDefaultPolicies(db);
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
      rmSync(tmp, { recursive: true, force: true });
    });
    type Profile = {
      id: string;
      name: string;
      preferredProtocol: string;
      torrentDelayMinutes: number;
      usenetDelayMinutes: number;
      bypassAboveFormatScore: number | null;
    };
    type List = {
      profiles: Profile[];
      activeProfileId: string;
      revision: string;
      createdId?: string;
    };
    const request = (method: "GET" | "POST" | "PUT" | "DELETE", suffix = "", payload?: object) =>
      app.inject({
        method,
        url: `/api/v1/studio/delay-profiles${suffix}`,
        headers: { cookie },
        ...(payload ? { payload } : {}),
      });
    const list = async (): Promise<List> => {
      const r = await request("GET");
      expect(r.statusCode).toBe(200);
      return r.json();
    };
    const create = async (name: string = randomUUID()): Promise<List> => {
      const current = await list();
      const r = await request("POST", "", { name, expectedRevision: current.revision });
      expect(r.statusCode, r.body).toBe(201);
      return r.json();
    };

    it("creates, edits, clones, selects and deletes with whole-list revisions", async () => {
      const original = await list();
      const lastDelete = await request("DELETE", `/${original.activeProfileId}`, {
        expectedRevision: original.revision,
      });
      expect(lastDelete.statusCode).toBe(409);
      expect(lastDelete.body).toContain("last delay profile");
      let current = await create("Evening delay");
      const id = current.createdId!;
      expect(current.activeProfileId).toBe(original.activeProfileId);
      const edit = await request("PUT", `/${id}`, {
        name: "Evening delay",
        preferredProtocol: "usenet",
        torrentDelayMinutes: 120,
        usenetDelayMinutes: 20,
        bypassAboveFormatScore: -20,
        expectedRevision: current.revision,
      });
      expect(edit.statusCode, edit.body).toBe(200);
      current = edit.json();
      const clone = await request("POST", "", {
        name: "Clone delay",
        cloneId: id,
        expectedRevision: current.revision,
      });
      expect(clone.statusCode).toBe(201);
      current = clone.json();
      expect(current.profiles.find((p) => p.id === current.createdId)).toMatchObject({
        torrentDelayMinutes: 120,
        bypassAboveFormatScore: -20,
      });
      const select = await request("PUT", "/active", {
        profileId: id,
        expectedRevision: current.revision,
      });
      expect(select.statusCode).toBe(200);
      current = select.json();
      const policy = await loadDefaultPolicy(db);
      expect(policy.delay).toMatchObject({
        torrentDelayMinutes: 120,
        usenetDelayMinutes: 20,
        preferredProtocol: "usenet",
      });
      expect((await loadPolicyById(db, policy.profileId)).delay).toEqual(policy.delay);
      expect(
        (await request("DELETE", `/${id}`, { expectedRevision: current.revision })).statusCode
      ).toBe(409);
      const cloneId = current.profiles.find((p) => p.name === "Clone delay")!.id;
      const removed = await request("DELETE", `/${cloneId}`, {
        expectedRevision: current.revision,
      });
      expect(removed.statusCode).toBe(200);
      expect(removed.json().profiles.some((p: Profile) => p.id === cloneId)).toBe(false);
    });

    it("editing the implicit default pins it so the donor source sync cannot overwrite it", async () => {
      const pinned = await db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", "delay.activeProfileId")
        .executeTakeFirst();
      await db.deleteFrom("app_settings").where("key", "=", "delay.activeProfileId").execute();
      try {
        const current = await list();
        const implicit = current.profiles.find((p) => p.id === current.activeProfileId)!;
        const edit = await request("PUT", `/${implicit.id}`, {
          name: implicit.name,
          preferredProtocol: "torrent",
          torrentDelayMinutes: 90,
          usenetDelayMinutes: 0,
          bypassAboveFormatScore: 250,
          expectedRevision: current.revision,
        });
        expect(edit.statusCode, edit.body).toBe(200);
        const active = await db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "delay.activeProfileId")
          .executeTakeFirst();
        expect(active?.value).toBe(implicit.id);
      } finally {
        await db.deleteFrom("app_settings").where("key", "=", "delay.activeProfileId").execute();
        if (pinned)
          await db
            .insertInto("app_settings")
            .values({
              key: "delay.activeProfileId",
              value: pinned.value,
              updated_at: new Date().toISOString(),
            })
            .execute();
      }
    });

    it("serializes racing edit, activation, and deletion against one revision", async () => {
      const current = await create();
      const id = current.createdId!;
      const profile = current.profiles.find((p) => p.id === id)!;
      const results = await Promise.all([
        request("PUT", `/${id}`, {
          ...profile,
          name: "Raced name",
          expectedRevision: current.revision,
        }),
        request("PUT", "/active", { profileId: id, expectedRevision: current.revision }),
        request("DELETE", `/${id}`, { expectedRevision: current.revision }),
      ]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409, 409]);
      expect((await list()).revision).not.toBe(current.revision);
    });

    it("rejects casefold duplicate names and out-of-bounds values", async () => {
      const current = await create("Unique delay");
      expect(
        (await request("POST", "", { name: " UNIQUE DELAY ", expectedRevision: current.revision }))
          .statusCode
      ).toBe(409);
      const profile = current.profiles.find((p) => p.id === current.createdId)!;
      for (const extra of [
        { torrentDelayMinutes: -1 },
        { usenetDelayMinutes: 10081 },
        { torrentDelayMinutes: 0.5 },
        { bypassAboveFormatScore: 1000001 },
      ]) {
        expect(
          (
            await request("PUT", `/${profile.id}`, {
              ...profile,
              ...extra,
              expectedRevision: current.revision,
            })
          ).statusCode
        ).toBe(400);
      }
    });

    it("wakes only pending intents when active policy changes and preserves retry history", async () => {
      const policy = await loadDefaultPolicy(db);
      const pending = await new AcquisitionDelays(db).defer(
        { resourceRef: "movie:pending" },
        policy,
        "2099-01-01T00:00:00.000Z",
        "test"
      );
      const exhausted = await new AcquisitionDelays(db).defer(
        { resourceRef: "movie:exhausted" },
        policy,
        "2099-01-01T00:00:00.000Z",
        "test"
      );
      await db
        .updateTable("acquisition_delays")
        .set({ attempts: 4 })
        .where("id", "=", pending)
        .execute();
      await db
        .updateTable("acquisition_delays")
        .set({ state: "exhausted", attempts: 12 })
        .where("id", "=", exhausted)
        .execute();
      const current = await list();
      const active = current.profiles.find((p) => p.id === current.activeProfileId)!;
      expect(
        (
          await request("PUT", `/${active.id}`, {
            ...active,
            torrentDelayMinutes: 3,
            expectedRevision: current.revision,
          })
        ).statusCode
      ).toBe(200);
      const row = await db
        .selectFrom("acquisition_delays")
        .selectAll()
        .where("id", "=", pending)
        .executeTakeFirstOrThrow();
      expect(Date.parse(row.next_at)).toBeLessThanOrEqual(Date.now());
      expect(row.attempts).toBe(4);
      expect(
        (
          await db
            .selectFrom("acquisition_delays")
            .selectAll()
            .where("id", "=", exhausted)
            .executeTakeFirstOrThrow()
        ).state
      ).toBe("exhausted");
    });

    it("fails acquisition closed for an invalid explicitly selected profile", async () => {
      const previous = await db
        .selectFrom("app_settings")
        .selectAll()
        .where("key", "=", "delay.activeProfileId")
        .executeTakeFirstOrThrow();
      await db
        .updateTable("app_settings")
        .set({ value: "missing" })
        .where("key", "=", previous.key)
        .execute();
      try {
        await expect(loadDefaultPolicy(db)).rejects.toThrow("Active delay profile is missing");
      } finally {
        await db
          .updateTable("app_settings")
          .set({ value: previous.value })
          .where("key", "=", previous.key)
          .execute();
      }
    });

    it("requires admin authentication for every mutation", async () => {
      const current = await list();
      const profile = current.profiles[0]!;
      const calls = [
        {
          method: "POST" as const,
          suffix: "",
          payload: { name: "Denied", expectedRevision: current.revision },
        },
        {
          method: "PUT" as const,
          suffix: `/${profile.id}`,
          payload: { ...profile, expectedRevision: current.revision },
        },
        {
          method: "PUT" as const,
          suffix: "/active",
          payload: { profileId: profile.id, expectedRevision: current.revision },
        },
        {
          method: "DELETE" as const,
          suffix: `/${profile.id}`,
          payload: { expectedRevision: current.revision },
        },
      ];
      expect(
        (await app.inject({ method: "GET", url: "/api/v1/studio/delay-profiles" })).statusCode
      ).toBe(401);
      await db.updateTable("users").set({ role: "user" }).where("username", "=", "admin").execute();
      try {
        for (const call of calls)
          expect((await request(call.method, call.suffix, call.payload)).statusCode).toBe(403);
      } finally {
        await db
          .updateTable("users")
          .set({ role: "admin" })
          .where("username", "=", "admin")
          .execute();
      }
    });

    it("keeps profiles readable but blocks all writes in Observe", async () => {
      const current = await list();
      const profile = current.profiles[0]!;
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
        for (const [method, suffix, payload] of [
          ["POST", "", { name: "Observe", expectedRevision: current.revision }],
          ["PUT", `/${profile.id}`, { ...profile, expectedRevision: current.revision }],
          ["PUT", "/active", { profileId: profile.id, expectedRevision: current.revision }],
          ["DELETE", `/${profile.id}`, { expectedRevision: current.revision }],
        ] as const)
          expect((await request(method, suffix, payload)).statusCode).toBe(503);
        expect((await list()).revision).toBe(current.revision);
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
