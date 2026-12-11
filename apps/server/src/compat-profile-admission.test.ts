import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { loadConfig } from "@mediarr/config";
import { nowIso, sql } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { ensureDefaultRepresentations } from "./services/representations.js";
import type { DomainEvent } from "@mediarr/jobs";
import { normalizeEvent } from "@mediarr/notifications";

async function inventory() {
  const rows: Record<string, unknown> = {};
  for (const table of [
    "media_identities",
    "movies",
    "series",
    "seasons",
    "episodes",
    "movie_editions",
    "movie_representations",
    "episode_representations",
    "external_aliases",
    "resource_tags",
    "events",
    "jobs",
  ] as const)
    rows[table] = await ctx.handle.db.selectFrom(table).selectAll().execute();
  return rows;
}

it("rolls back Movie PUT policy and monitoring when tags refuse", async () => {
  const headers = { "x-api-key": token };
  const created = await app.inject({
    method: "POST",
    url: "/compat/radarr/api/v3/movie",
    headers,
    payload: { title: "Atomic edit", tmdbId: 788007 },
  });
  expect(created.statusCode, created.body).toBe(201);
  const profiles = await app.inject({
    method: "GET",
    url: "/compat/radarr/api/v3/qualityProfile",
    headers,
  });
  const before = await inventory();
  const rejected = await app.inject({
    method: "PUT",
    url: "/compat/radarr/api/v3/movie",
    headers,
    payload: {
      id: created.json().id,
      monitored: false,
      qualityProfileId: profiles.json()[0].id,
      tags: [999999],
      addOptions: { searchForMovie: true },
    },
  });
  expect(rejected.statusCode, rejected.body).toBe(400);
  expect(await inventory()).toEqual(before);
});

let ctx: TestDbContext;
let app: FastifyInstance;
let runtime: Runtime;
let dir: string;
let token: string;
it("refuses a new numeric mapping for a corrupt Movie legacy policy while retaining known historical IDs", async () => {
  const headers = { "x-api-key": token };
  const created = await app.inject({
    method: "POST",
    url: "/compat/radarr/api/v3/movie",
    headers,
    payload: { title: "Legacy mapping", tmdbId: 788008 },
  });
  expect(created.statusCode, created.body).toBe(201);
  const movie = await ctx.handle.db
    .selectFrom("movies")
    .select("identity_id")
    .where("title", "=", "Legacy mapping")
    .executeTakeFirstOrThrow();
  const url = `/compat/radarr/api/v3/movie/${created.json().id}`;
  try {
    await ctx.handle.db
      .updateTable("movies")
      .set({ monitor_policy: "never-mapped-policy" })
      .where("identity_id", "=", movie.identity_id)
      .execute();
    const rejected = await app.inject({ method: "GET", url, headers });
    expect(rejected.statusCode, rejected.body).toBe(409);
    expect(
      await ctx.handle.db
        .selectFrom("compat_numeric_ids")
        .selectAll()
        .where("resource_ref", "=", "quality-profile:never-mapped-policy")
        .execute()
    ).toEqual([]);
    await ctx.handle.db
      .updateTable("movies")
      .set({ monitor_policy: "missing-fixture-profile" })
      .where("identity_id", "=", movie.identity_id)
      .execute();
    const historical = await app.inject({ method: "GET", url, headers });
    expect(historical.statusCode, historical.body).toBe(200);
    expect(historical.json().qualityProfileId).toBe(900001);
  } finally {
    await ctx.handle.db
      .updateTable("movies")
      .set({ monitor_policy: null })
      .where("identity_id", "=", movie.identity_id)
      .execute();
  }
});
beforeAll(async () => {
  ctx = await createSqliteTestDb();
  dir = mkdtempSync(path.join(tmpdir(), "mediarr-next-compat-"));
  runtime = createRuntime(ctx.handle.db, { dataDir: dir });
  app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(dir, "no-dist"),
  });
  await ensureDefaultPolicies(ctx.handle.db);
  await ensureDefaultRepresentations(ctx.handle.db, runtime.libraryRoots);
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "fixture-compat-password" },
  });
  const cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
  const issued = await app.inject({
    method: "POST",
    url: "/api/v1/tokens",
    headers: { cookie },
    payload: { name: "fixture-compat", scopes: ["compat:radarr", "compat:sonarr"] },
  });
  expect(issued.statusCode, issued.body).toBe(201);
  token = issued.json().token;
  await ctx.handle.db
    .insertInto("compat_numeric_ids")
    .values({
      numeric_id: 900001,
      resource_ref: "quality-profile:missing-fixture-profile",
      created_at: nowIso(),
    })
    .execute();
});
afterAll(async () => {
  await runtime?.stop();
  await app?.close();
  await ctx?.cleanup();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

it.each([900001, 999999])(
  "refuses new Movie with stale/unknown quality selection %s before creating identities",
  async (qualityProfileId) => {
    const before = await ctx.handle.db.selectFrom("media_identities").selectAll().execute();
    const response = await app.inject({
      method: "POST",
      url: "/compat/radarr/api/v3/movie",
      headers: { "x-api-key": token },
      payload: {
        title: "Invalid fixture",
        tmdbId: qualityProfileId,
        qualityProfileId,
      },
    });
    expect(response.statusCode, response.body).toBe(400);
    expect(await ctx.handle.db.selectFrom("media_identities").selectAll().execute()).toEqual(
      before
    );
  }
);

it.each([900001, 999999])(
  "refuses Movie profile edit %s without changing monitoring",
  async (qualityProfileId) => {
    const added = await app.inject({
      method: "POST",
      url: "/compat/radarr/api/v3/movie",
      headers: { "x-api-key": token },
      payload: {
        title: "Existing fixture",
        tmdbId: qualityProfileId + 1000000,
      },
    });
    expect(added.statusCode, added.body).toBe(201);
    const before = await ctx.handle.db
      .selectFrom("movies")
      .selectAll()
      .orderBy("identity_id")
      .execute();
    const response = await app.inject({
      method: "PUT",
      url: "/compat/radarr/api/v3/movie",
      headers: { "x-api-key": token },
      payload: {
        id: added.json().id,
        qualityProfileId,
        monitored: false,
      },
    });
    expect(response.statusCode, response.body).toBe(400);
    expect(
      await ctx.handle.db.selectFrom("movies").selectAll().orderBy("identity_id").execute()
    ).toEqual(before);
  }
);

it.each(["movie", "series"] as const)(
  "rolls back %s Add if tag assignment refuses",
  async (domain) => {
    const before = await inventory();
    const response = await app.inject({
      method: "POST",
      url: `/compat/${domain === "movie" ? "radarr" : "sonarr"}/api/v3/${domain}`,
      headers: { "x-api-key": token },
      payload: {
        title: "Invalid tags",
        [domain === "movie" ? "tmdbId" : "tvdbId"]: 788001,
        tags: [999999],
        seasons: [{ seasonNumber: 1, monitored: true }],
        addOptions: { searchForMovie: true, searchForMissingEpisodes: true },
      },
    });
    expect(response.statusCode, response.body).toBe(400);
    expect(await inventory()).toEqual(before);
  }
);

it.each(["movie", "series"] as const)(
  "rolls back %s Add if durable audit refuses",
  async (domain) => {
    const before = await inventory();
    const published: DomainEvent[] = [];
    const listener = (event: DomainEvent) => {
      published.push(event);
    };
    runtime.events.live.on("event", listener);
    await sql
      .raw(
        `create trigger fail_compat_audit before insert on events when new.type = 'compat.${domain}.added' begin select raise(abort, 'fixture compat audit refusal'); end`
      )
      .execute(ctx.handle.db);
    try {
      const response = await app.inject({
        method: "POST",
        url: `/compat/${domain === "movie" ? "radarr" : "sonarr"}/api/v3/${domain}`,
        headers: { "x-api-key": token },
        payload: {
          title: "Audit rollback",
          [domain === "movie" ? "tmdbId" : "tvdbId"]: 788002,
          seasons: [{ seasonNumber: 1, monitored: true }],
          addOptions: { searchForMovie: true, searchForMissingEpisodes: true },
        },
      });
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(await inventory()).toEqual(before);
      expect(published).toEqual([]);
    } finally {
      runtime.events.live.off("event", listener);
      await sql`drop trigger fail_compat_audit`.execute(ctx.handle.db);
    }
  }
);

it.each(["movie", "series"] as const)(
  "publishes exactly one %s audit after commit",
  async (domain) => {
    const observed: unknown[] = [];
    runtime.events.setAppendHook(async (event) => {
      const stored = await ctx.handle.db
        .selectFrom("events")
        .select("id")
        .where("id", "=", event.id)
        .executeTakeFirst();
      observed.push({ phase: "hook", stored: stored?.id, event });
    });
    const emitted: DomainEvent[] = [];
    const listener = (event: DomainEvent) => {
      emitted.push(event);
      observed.push({ phase: "live" });
    };
    runtime.events.live.on("event", listener);
    try {
      const response = await app.inject({
        method: "POST",
        url: `/compat/${domain === "movie" ? "radarr" : "sonarr"}/api/v3/${domain}`,
        headers: { "x-api-key": token },
        payload: {
          title: "Committed event",
          [domain === "movie" ? "tmdbId" : "tvdbId"]: 788003,
          seasons: [{ seasonNumber: 1, monitored: true }],
        },
      });
      expect(response.statusCode, response.body).toBe(201);
      expect(emitted).toHaveLength(1);
      const event = emitted[0]!;
      expect(event.type).toBe(`compat.${domain}.added`);
      expect(observed).toEqual([{ phase: "hook", stored: event.id, event }, { phase: "live" }]);
      expect(
        await ctx.handle.db.selectFrom("events").select("id").where("id", "=", event.id).execute()
      ).toHaveLength(1);
      expect(
        normalizeEvent({ ...event, payload: event.payload as Record<string, unknown> })
      ).toBeNull();
    } finally {
      runtime.events.setAppendHook(null);
      runtime.events.live.off("event", listener);
    }
  }
);

it.each(["hook", "listener"] as const)(
  "does not report a committed Movie as failed when its %s throws",
  async (failure) => {
    const listener = () => {
      if (failure === "listener") throw new Error("fixture live failure");
    };
    runtime.events.setAppendHook(async () => {
      if (failure === "hook") throw new Error("fixture hook failure");
    });
    runtime.events.live.on("event", listener);
    try {
      const response = await app.inject({
        method: "POST",
        url: "/compat/radarr/api/v3/movie",
        headers: { "x-api-key": token },
        payload: { title: `Committed ${failure}`, tmdbId: failure === "hook" ? 788004 : 788005 },
      });
      expect(response.statusCode, response.body).toBe(201);
      expect(
        await ctx.handle.db
          .selectFrom("movies")
          .select("identity_id")
          .where("title", "=", `Committed ${failure}`)
          .execute()
      ).toHaveLength(1);
    } finally {
      runtime.events.setAppendHook(null);
      runtime.events.live.off("event", listener);
    }
  }
);

it.each(["movie", "series"] as const)(
  "preserves existing %s state when replayed Add tags refuse",
  async (domain) => {
    const url = `/compat/${domain === "movie" ? "radarr" : "sonarr"}/api/v3/${domain}`;
    const payload = {
      title: "Original",
      [domain === "movie" ? "tmdbId" : "tvdbId"]: 788006,
      seasons: [{ seasonNumber: 1, monitored: true }],
    };
    const created = await app.inject({
      method: "POST",
      url,
      headers: { "x-api-key": token },
      payload,
    });
    expect(created.statusCode, created.body).toBe(201);
    const profiles = await app.inject({
      method: "GET",
      url: `/compat/${domain === "movie" ? "radarr" : "sonarr"}/api/v3/qualityProfile`,
      headers: { "x-api-key": token },
    });
    const before = await inventory();
    const rejected = await app.inject({
      method: "POST",
      url,
      headers: { "x-api-key": token },
      payload: {
        ...payload,
        qualityProfileId: profiles.json()[0].id,
        tags: [999999],
        seasons: [{ seasonNumber: 1, monitored: false }],
      },
    });
    expect(rejected.statusCode, rejected.body).toBe(400);
    expect(await inventory()).toEqual(before);
  }
);
