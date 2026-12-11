import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, type CampaignsTable } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import { blockedReleaseTitles } from "@mediarr/acquisition";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";
import { listWanted } from "./services/wanted.js";
import { listHuntTargets } from "./services/huntTargets.js";
import { ensureDefaultPolicies } from "./services/policy.js";

/** Ledger #269 Movie/Series parity wave: minimum availability, mass editor and blocklist. */

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let adminCookie: string;
let userCookie: string;

function cookieFrom(response: { cookies: { name: string; value: string }[] }): string {
  const cookie = response.cookies.find((entry) => entry.name === "mediarr_session");
  if (!cookie) throw new Error("session cookie missing");
  return `mediarr_session=${cookie.value}`;
}

const db = () => dbCtx.handle.db;

async function movie(title: string, status: "announced" | "released" | "unknown" = "released") {
  const id = await new MovieRepository(db()).create({ title, status });
  return id;
}

async function releaseDates(identityId: string, value: unknown[]) {
  await db()
    .insertInto("metadata_fields")
    .values({
      identity_id: identityId,
      field: "availability",
      value: JSON.stringify(value),
      source_provider: "tmdb",
      source_id: null,
      fetched_at: nowIso(),
      confidence: 0.9,
      locked: 0,
      locked_at: null,
      stale: 0,
    })
    .execute();
}

async function failedGrab(resourceRef: string, title: string): Promise<string> {
  const id = randomUUID();
  await db()
    .insertInto("grabs")
    .values({
      id,
      release_title: title,
      resource_ref: resourceRef,
      indexer_id: null,
      download_client_id: null,
      external_client_job_id: null,
      status: "failed",
      grabbed_at: nowIso(),
      completed_at: null,
      import_plan_id: null,
      correlation_id: randomUUID(),
      stall_strikes: 0,
      last_progress: null,
      last_progress_at: null,
      failure_reason: "client_rejected: the torrent",
      output_path: null,
      representation_slot: null,
      representation_slot_id: null,
      representation_slot_key: null,
      idempotency_key: randomUUID(),
    })
    .execute();
  return id;
}

function campaign(type: CampaignsTable["type"]): CampaignsTable {
  const now = nowIso();
  return {
    id: randomUUID(),
    name: "Synthetic movie Hunt",
    type,
    domain: "movie",
    state: "active",
    batch_size: 50,
    cooldown_hours: 24,
    max_queue_depth: 50,
    cursor: null,
    last_serviced_at: null,
    items_searched: 0,
    items_found: 0,
    created_at: now,
    updated_at: now,
  };
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-movie-series-parity-"));
  dbCtx = await createSqliteTestDb();
  await ensureDefaultPolicies(db());
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(db(), { pollMs: 25, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "x"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery-admin" },
  });
  expect(setup.statusCode, setup.body).toBe(200);
  adminCookie = cookieFrom(setup);
  await createUser(db(), {
    username: "normal-user",
    password: "correct-horse-battery-user",
    role: "user",
  });
  const login = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username: "normal-user", password: "correct-horse-battery-user" },
  });
  userCookie = cookieFrom(login);
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("movie minimum availability", () => {
  it("gates Wanted, missing Hunts and the explanation; announced opts in early", async () => {
    // released in cinemas months ago, digital release still in the future
    const cinemaOnly = await movie("Cinema Only");
    await releaseDates(cinemaOnly, [
      { region: "US", date: "2026-01-01T00:00:00.000Z", type: 3 },
      { region: "US", date: "2999-01-01T00:00:00.000Z", type: 4 },
    ]);
    const released = await movie("Out On Disc");
    await releaseDates(released, [{ region: "US", date: "2020-01-01", type: 5 }]);
    const announced = await movie("Far Future", "announced");

    const wantedIds = async () =>
      (await listWanted(db(), { state: "missing", domain: "movie" })).items.map((i) => i.id);
    const huntIds = async () =>
      (await listHuntTargets(db(), campaign("missing"), null, 50)).map((t) => t.resourceRef);

    expect(await wantedIds()).toEqual([released]);
    expect(await huntIds()).toEqual([`movie:${released}`]);
    const wanted = await listWanted(db(), { state: "missing", domain: "movie" });
    expect(wanted.limitations.join(" ")).toMatch(/minimum availability/);

    const explain = await app.inject({
      method: "GET",
      url: `/api/v1/explain?resourceRef=movie:${cinemaOnly}`,
      headers: { cookie: adminCookie },
    });
    expect(explain.statusCode, explain.body).toBe(200);
    expect(explain.body).toContain("Not available until 2999-01-01");

    // per-movie edit: in cinemas makes the theatrical release wanted
    const patch = await app.inject({
      method: "PATCH",
      url: `/api/v1/movies/${cinemaOnly}`,
      headers: { cookie: adminCookie },
      payload: { minimumAvailability: "in_cinemas" },
    });
    expect(patch.statusCode, patch.body).toBe(200);
    expect(patch.json()).toMatchObject({
      minimumAvailability: "in_cinemas",
      monitored: true,
      availability: { available: true, availableFrom: "2026-01-01" },
    });
    expect((await wantedIds()).sort()).toEqual([cinemaOnly, released].sort());

    // mass editor: announced on the far-future movie
    const bulk = await app.inject({
      method: "POST",
      url: "/api/v1/movies/bulk",
      headers: { cookie: adminCookie },
      payload: {
        ids: [announced],
        action: "set-minimum-availability",
        minimumAvailability: "announced",
      },
    });
    expect(bulk.statusCode, bulk.body).toBe(200);
    expect(bulk.json()).toMatchObject({ updated: 1, action: "set-minimum-availability" });
    expect((await wantedIds()).sort()).toEqual([announced, cinemaOnly, released].sort());
    expect(await huntIds()).toContain(`movie:${announced}`);

    const detail = await app.inject({
      method: "GET",
      url: `/api/v1/movies/${announced}`,
      headers: { cookie: adminCookie },
    });
    expect(detail.json().availability).toMatchObject({
      minimumAvailability: "announced",
      available: true,
    });
  });

  it("gates cutoff Hunts by availability too (Radarr cutoff-unmet search skips unavailable movies)", async () => {
    const id = await movie("Upgrade Pending");
    await releaseDates(id, [{ region: "US", date: "2999-01-01", type: 4 }]);
    const asset = randomUUID();
    const now = nowIso();
    await db()
      .insertInto("file_assets")
      .values({
        id: asset,
        path: "/library/Upgrade.Pending.2026.WEBDL-1080p.mkv",
        size_bytes: 1000,
        mtime: null,
        media_info: null,
        discovered_at: now,
        verified_at: now,
        missing_since: null,
        created_at: now,
        updated_at: now,
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: "WEBDL-1080p",
        post_processing_until: null,
      })
      .execute();
    const repo = new MovieRepository(db());
    await repo.attachFile((await repo.get(id))!.editions[0]!.id, asset);
    await db()
      .updateTable("quality_profiles")
      .set({ cutoff: "Bluray-1080p", upgrades_allowed: 1 })
      .execute();
    const cutoffRefs = async () =>
      (await listHuntTargets(db(), campaign("cutoff"), null, 200)).map((t) => t.resourceRef);
    expect(await cutoffRefs()).not.toContain(`movie:${id}`);
    await db()
      .updateTable("movies")
      .set({ minimum_availability: "announced" })
      .where("identity_id", "=", id)
      .execute();
    expect(await cutoffRefs()).toContain(`movie:${id}`);
  });

  it("keeps pre-0131 legacy movies on the previous rule until the operator switches them", async () => {
    const legacy = await movie("Legacy Cinema Run");
    const fresh = await movie("Fresh Cinema Run");
    for (const id of [legacy, fresh])
      await releaseDates(id, [
        { region: "US", date: "2026-01-01", type: 3 },
        { region: "US", date: "2999-01-01", type: 4 },
      ]);
    await db()
      .updateTable("movies")
      .set({ minimum_availability: "legacy_status" })
      .where("identity_id", "=", legacy)
      .execute();
    const wanted = async () =>
      (await listWanted(db(), { state: "missing", domain: "movie", limit: 100 })).items.map(
        (i) => i.id
      );
    const hunted = async () =>
      (await listHuntTargets(db(), campaign("missing"), null, 200)).map((t) => t.resourceRef);
    expect(await wanted()).toContain(legacy);
    expect(await wanted()).not.toContain(fresh);
    expect(await hunted()).toContain(`movie:${legacy}`);
    expect(await hunted()).not.toContain(`movie:${fresh}`);
    const detail = await app.inject({
      method: "GET",
      url: `/api/v1/movies/${legacy}`,
      headers: { cookie: adminCookie },
    });
    expect(detail.json().availability).toMatchObject({
      minimumAvailability: "legacy_status",
      available: true,
      automaticSearch: true,
    });
    // the operator cannot set legacy, only leave it
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/v1/movies/${fresh}`,
          headers: { cookie: adminCookie },
          payload: { minimumAvailability: "legacy_status" },
        })
      ).statusCode
    ).toBe(400);
    const switched = await app.inject({
      method: "PATCH",
      url: `/api/v1/movies/${legacy}`,
      headers: { cookie: adminCookie },
      payload: { minimumAvailability: "released" },
    });
    expect(switched.statusCode, switched.body).toBe(200);
    expect(await wanted()).not.toContain(legacy);
    expect(await hunted()).not.toContain(`movie:${legacy}`);
  });

  it("shows each choice's date and converts every legacy movie in one step (FS043/FS044)", async () => {
    const first = await movie("Legacy Convert One");
    const second = await movie("Legacy Convert Two");
    await releaseDates(first, [
      { region: "US", date: "2026-01-01", type: 3 },
      { region: "US", date: "2999-03-12", type: 4 },
    ]);
    await db()
      .updateTable("movies")
      .set({ minimum_availability: "legacy_status" })
      .where("identity_id", "in", [first, second])
      .execute();
    const detail = await app.inject({
      method: "GET",
      url: `/api/v1/movies/${first}`,
      headers: { cookie: adminCookie },
    });
    const availability = detail.json().availability;
    expect(availability.legacyCount).toBeGreaterThanOrEqual(2);
    expect(availability.choices).toEqual([
      { minimumAvailability: "announced", available: true, availableFrom: null },
      { minimumAvailability: "in_cinemas", available: true, availableFrom: "2026-01-01" },
      { minimumAvailability: "released", available: false, availableFrom: "2999-03-12" },
    ]);
    // FS021: the hero's three dates (no Belgian row here, so the earliest anywhere)
    expect(availability.releaseDates).toEqual({
      region: null,
      cinema: "2026-01-01",
      digital: "2999-03-12",
      physical: null,
    });
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/movies/minimum-availability/legacy",
          headers: { cookie: userCookie },
          payload: { minimumAvailability: "released" },
        })
      ).statusCode
    ).toBe(403);
    const converted = await app.inject({
      method: "POST",
      url: "/api/v1/movies/minimum-availability/legacy",
      headers: { cookie: adminCookie },
      payload: { minimumAvailability: "released" },
    });
    expect(converted.statusCode, converted.body).toBe(200);
    expect(converted.json().updated).toBeGreaterThanOrEqual(2);
    const left = await db()
      .selectFrom("movies")
      .select("identity_id")
      .where("minimum_availability", "=", "legacy_status")
      .execute();
    expect(left).toEqual([]);
    const after = await app.inject({
      method: "GET",
      url: `/api/v1/movies/${second}`,
      headers: { cookie: adminCookie },
    });
    expect(after.json().availability.minimumAvailability).toBe("released");
    expect(after.json().availability.legacyCount).toBeUndefined();
  });

  it("returns the stored Dutch summary next to the English one (FS022)", async () => {
    const id = await movie("Dutch Summary");
    const detail = async () =>
      (
        await app.inject({ method: "GET", url: `/api/v1/movies/${id}`, headers: { cookie: adminCookie } })
      ).json() as { overviewNl: string | null };
    expect((await detail()).overviewNl).toBeNull();
    await db()
      .insertInto("metadata_fields")
      .values({
        identity_id: id,
        field: "overviewNl",
        value: JSON.stringify("Een Nederlandse samenvatting."),
        source_provider: "tmdb",
        source_id: null,
        fetched_at: nowIso(),
        confidence: 0.9,
        locked: 0,
        locked_at: null,
        stale: 0,
      })
      .execute();
    expect((await detail()).overviewNl).toBe("Een Nederlandse samenvatting.");
  });

  it("defaults a genuinely new movie (repository create) to the Radarr released rule", async () => {
    const id = await movie("Brand New Add");
    const row = await db()
      .selectFrom("movies")
      .select("minimum_availability")
      .where("identity_id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.minimum_availability).toBe("released");
  });

  it("validates input and keeps edits admin-only", async () => {
    const id = await movie("Validated");
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/v1/movies/${id}`,
          headers: { cookie: adminCookie },
          payload: { minimumAvailability: "preDB" },
        })
      ).statusCode
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/v1/movies/${id}`,
          headers: { cookie: adminCookie },
          payload: {},
        })
      ).statusCode
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/api/v1/movies/${id}`,
          headers: { cookie: userCookie },
          payload: { minimumAvailability: "announced" },
        })
      ).statusCode
    ).toBe(403);
    // monitor-only patch still works as before
    const monitored = await app.inject({
      method: "PATCH",
      url: `/api/v1/movies/${id}`,
      headers: { cookie: adminCookie },
      payload: { monitored: false },
    });
    expect(monitored.json()).toMatchObject({ monitored: false, minimumAvailability: "released" });
  });
});

describe("release blocklist", () => {
  it("lists failed grabs and manual entries, removes them, and re-blocks a new failure", async () => {
    const id = await movie("Blocklisted Movie");
    const ref = `movie:${id}`;
    const grab = await failedGrab(ref, "Blocklisted.Movie.2026.1080p.WEB-DL-BAD");
    expect(await blockedReleaseTitles(db(), ref)).toEqual(
      new Set(["Blocklisted.Movie.2026.1080p.WEB-DL-BAD"])
    );

    expect((await app.inject({ method: "GET", url: "/api/v1/blocklist" })).statusCode).toBe(401);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/blocklist",
          headers: { cookie: userCookie },
        })
      ).statusCode
    ).toBe(403);

    const list = await app.inject({
      method: "GET",
      url: `/api/v1/blocklist?resourceRef=${encodeURIComponent(ref)}`,
      headers: { cookie: adminCookie },
    });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json()).toMatchObject({
      total: 1,
      entries: [
        {
          id: `grab:${grab}`,
          source: "failed_grab",
          releaseTitle: "Blocklisted.Movie.2026.1080p.WEB-DL-BAD",
          reason: "client_rejected: the torrent",
          resourceTitle: "Blocklisted Movie",
          resourceHref: `/movie/${id}`,
        },
      ],
    });

    const manual = await app.inject({
      method: "POST",
      url: "/api/v1/blocklist",
      headers: { cookie: adminCookie },
      payload: {
        resourceRef: ref,
        releaseTitle: "Blocklisted.Movie.2026.2160p.FAKE",
        reason: "fake",
      },
    });
    expect(manual.statusCode, manual.body).toBe(201);
    const again = await app.inject({
      method: "POST",
      url: "/api/v1/blocklist",
      headers: { cookie: adminCookie },
      payload: { resourceRef: ref, releaseTitle: "Blocklisted.Movie.2026.2160p.FAKE" },
    });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ id: manual.json().id, created: false });
    expect((await blockedReleaseTitles(db(), ref)).size).toBe(2);

    // clearing the failed grab leaves the grab row itself untouched
    const removeGrab = await app.inject({
      method: "DELETE",
      url: `/api/v1/blocklist/grab:${grab}`,
      headers: { cookie: adminCookie },
    });
    expect(removeGrab.statusCode, removeGrab.body).toBe(200);
    expect(
      (await db().selectFrom("grabs").select("status").where("id", "=", grab).executeTakeFirst())
        ?.status
    ).toBe("failed");
    expect(await blockedReleaseTitles(db(), ref)).toEqual(
      new Set(["Blocklisted.Movie.2026.2160p.FAKE"])
    );
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/api/v1/blocklist/grab:${grab}`,
          headers: { cookie: adminCookie },
        })
      ).statusCode
    ).toBe(404);

    const removeManual = await app.inject({
      method: "DELETE",
      url: `/api/v1/blocklist/${manual.json().id}`,
      headers: { cookie: adminCookie },
    });
    expect(removeManual.statusCode).toBe(200);
    expect((await blockedReleaseTitles(db(), ref)).size).toBe(0);

    // the same title failing again is a new grab and blocks again
    await failedGrab(ref, "Blocklisted.Movie.2026.1080p.WEB-DL-BAD");
    expect(await blockedReleaseTitles(db(), ref)).toEqual(
      new Set(["Blocklisted.Movie.2026.1080p.WEB-DL-BAD"])
    );
  });

  it("blocks a release from a grab and refuses unknown grabs", async () => {
    const id = await movie("Grab Source");
    const grab = await failedGrab(`movie:${id}`, "Grab.Source.2026.720p");
    const byGrab = await app.inject({
      method: "POST",
      url: "/api/v1/blocklist",
      headers: { cookie: adminCookie },
      payload: { grabId: grab, reason: "wrong language" },
    });
    expect(byGrab.statusCode, byGrab.body).toBe(201);
    const missing = await app.inject({
      method: "POST",
      url: "/api/v1/blocklist",
      headers: { cookie: adminCookie },
      payload: { grabId: "no-such-grab" },
    });
    expect(missing.statusCode).toBe(404);
    const invalid = await app.inject({
      method: "POST",
      url: "/api/v1/blocklist",
      headers: { cookie: adminCookie },
      payload: { resourceRef: "not a ref", releaseTitle: "x" },
    });
    expect(invalid.statusCode).toBe(400);
  });

  it("stays default-closed under Observe/deny-all", async () => {
    const id = await movie("Observed");
    const grab = await failedGrab(`movie:${id}`, "Observed.2026.1080p");
    await db()
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
      .onConflict((conflict) =>
        conflict.column("key").doUpdateSet({ value: "1", updated_at: nowIso() })
      )
      .execute();
    try {
      for (const request of [
        { method: "DELETE" as const, url: `/api/v1/blocklist/grab:${grab}` },
        { method: "POST" as const, url: "/api/v1/blocklist", payload: { grabId: grab } },
        {
          method: "PATCH" as const,
          url: `/api/v1/movies/${id}`,
          payload: { minimumAvailability: "announced" },
        },
        {
          method: "POST" as const,
          url: "/api/v1/movies/minimum-availability/legacy",
          payload: { minimumAvailability: "released" },
        },
      ]) {
        const denied = await app.inject({ ...request, headers: { cookie: adminCookie } });
        expect(denied.statusCode, denied.body).toBe(503);
        expect(denied.json().code).toBe("EFFECT_DENIED");
      }
      const read = await app.inject({
        method: "GET",
        url: "/api/v1/blocklist",
        headers: { cookie: adminCookie },
      });
      expect(read.statusCode).toBe(200);
    } finally {
      await db()
        .updateTable("app_settings")
        .set({ value: "0", updated_at: nowIso() })
        .where("key", "=", "runtime.denyAllSideEffects")
        .execute();
    }
    expect(await blockedReleaseTitles(db(), `movie:${id}`)).toEqual(
      new Set(["Observed.2026.1080p"])
    );
  });

  it("clears every failed attempt of the same release title and keeps one active manual row", async () => {
    const id = await movie("Retried Movie");
    const ref = `movie:${id}`;
    const first = await failedGrab(ref, "Retried.Movie.2026.1080p");
    await failedGrab(ref, "Retried.Movie.2026.1080p");
    const remove = await app.inject({
      method: "DELETE",
      url: `/api/v1/blocklist/grab:${first}`,
      headers: { cookie: adminCookie },
    });
    expect(remove.statusCode, remove.body).toBe(200);
    expect((await blockedReleaseTitles(db(), ref)).size).toBe(0);
    // the partial unique index refuses a second active manual row for the same title
    const row = (n: string) => ({
      id: n,
      source: "manual" as const,
      resource_ref: ref,
      release_title: "Retried.Movie.2026.2160p",
      grab_id: null,
      reason: null,
      created_at: nowIso(),
      created_by: null,
      removed_at: null,
      removed_by: null,
    });
    await db().insertInto("release_blocklist").values(row(randomUUID())).execute();
    await expect(
      db().insertInto("release_blocklist").values(row(randomUUID())).execute()
    ).rejects.toThrow();
  });

  it("hides adult and private-correlation entries outside the privacy scope (indistinguishable 404)", async () => {
    const adultRef = `adult-scene:${randomUUID()}`;
    const adultGrab = await failedGrab(adultRef, "Private.Scene.XXX.1080p");
    const privateCorrelation = randomUUID();
    await db()
      .insertInto("privacy_correlations")
      .values({ correlation_id: privateCorrelation, scope: "adult", created_at: nowIso() })
      .execute();
    const otherGrab = await failedGrab(`movie:${randomUUID()}`, "Private.Correlation.1080p");
    await db()
      .updateTable("grabs")
      .set({ correlation_id: privateCorrelation })
      .where("id", "=", otherGrab)
      .execute();
    const list = await app.inject({
      method: "GET",
      url: "/api/v1/blocklist?limit=500",
      headers: { cookie: adminCookie },
    });
    expect(list.body).not.toContain("Private.");
    const unknownGrab = await app.inject({
      method: "POST",
      url: "/api/v1/blocklist",
      headers: { cookie: adminCookie },
      payload: { grabId: randomUUID() },
    });
    expect(unknownGrab.statusCode).toBe(404);
    for (const request of [
      { method: "POST" as const, url: "/api/v1/blocklist", payload: { grabId: adultGrab } },
      { method: "POST" as const, url: "/api/v1/blocklist", payload: { grabId: otherGrab } },
      {
        method: "POST" as const,
        url: "/api/v1/blocklist",
        payload: { resourceRef: adultRef, releaseTitle: "x" },
      },
      { method: "DELETE" as const, url: `/api/v1/blocklist/grab:${adultGrab}` },
      { method: "DELETE" as const, url: `/api/v1/blocklist/grab:${otherGrab}` },
      { method: "GET" as const, url: `/api/v1/blocklist?resourceRef=${adultRef}` },
    ]) {
      const res = await app.inject({ ...request, headers: { cookie: adminCookie } });
      expect(res.statusCode, `${request.method} ${request.url}`).toBe(404);
      const strip = (body: string) => body.replace(/"correlationId":"[^"]*"/, "");
      expect(strip(res.body)).toBe(strip(unknownGrab.body));
    }
    // still blocked for searches: privacy hides the entry, never the rule
    expect(await blockedReleaseTitles(db(), adultRef)).toEqual(
      new Set(["Private.Scene.XXX.1080p"])
    );
  });
});
