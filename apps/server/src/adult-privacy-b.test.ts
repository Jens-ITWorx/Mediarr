import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { EVENT_CLASSES, NotificationRouter, normalizeEvent } from "@mediarr/notifications";
import { buildApp, redactUrlSecrets } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { mediaServerDrift, recordMediaServerPlayStates } from "./services/mediaServerDrift.js";
import { buildSupportBundle } from "./services/supportBundle.js";
import { registerPrivateCorrelation } from "./services/adultScope.js";

/**
 * Adult domain slice 2, part B (ADULT_DOMAIN_PLAN "Shared surfaces to filter"): notifications,
 * attention, monitoring, workbench, ownership, artwork/metadata, per-file routes, explain, storage,
 * media-server drift, the support bundle, logs, analytics, the assistant and recovery never hand an
 * adult row to anyone outside the privacy scope — administrators included — and the always-excluded
 * surfaces keep it out even inside the scope.
 */
const CANARY = "CANARY-ADULT-7f3a";
const PASSWORD = "correct-horse-battery";

let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string;
let config: ReturnType<typeof loadConfig>;
let plainCookie: string, permittedCookie: string, permittedId: string;
let sceneId: string, sceneRef: string, fileAssetId: string, physicalFileId: string;
let adultSourceId: string, grabId: string;
const adultPath = "/media/adult/Canary Studio/CANARY-ADULT-7f3a.mkv";

const call = (cookie: string, method: "GET" | "PUT" | "POST", url: string, payload?: unknown) =>
  app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(payload ? { payload: payload as never } : {}),
  });
const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `mediarr_session=${res.cookies.find((c) => c.name === "mediarr_session")!.value}`;
const db = () => dbCtx.handle.db;

/** Everything the adult seed can be recognised by in a response body. */
const leaks = (body: string) =>
  [CANARY, sceneId, fileAssetId, physicalFileId, adultSourceId, grabId, "adult-scene", "adult-studio"].filter(
    (needle) => body.includes(needle)
  );

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-adult-privacy-b-"));
  dbCtx = await createSqliteTestDb();
  config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { dataDir: tmp });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: PASSWORD },
  });
  plainCookie = cookieOf(setup);
  const created = await call(plainCookie, "POST", "/admin/users", {
    username: "permitted",
    password: PASSWORD,
    role: "admin",
    adminPassword: PASSWORD,
  });
  expect(created.statusCode, created.body).toBeLessThan(300);
  permittedId = created.json().id;
  permittedCookie = cookieOf(
    await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "permitted", password: PASSWORD },
    })
  );
  const grant = await call(plainCookie, "PUT", `/admin/users/${permittedId}/adult-access`, {
    granted: true,
    adminPassword: PASSWORD,
  });
  expect(grant.statusCode, grant.body).toBe(200);

  // seed through the gated adult API (scope on), then close the domain again
  expect((await call(permittedCookie, "PUT", "/adult/settings", { enabled: true })).statusCode).toBe(200);
  const studio = await call(permittedCookie, "POST", "/adult/studios", { name: `${CANARY} Studio` });
  const item = await call(permittedCookie, "POST", "/adult/items", {
    kind: "scene",
    title: CANARY,
    studioIdentityId: studio.json().identityId,
    releaseDate: "2026-01-15",
  });
  expect(item.statusCode, item.body).toBe(201);
  sceneId = item.json().identityId;
  sceneRef = item.json().resourceRef;

  const now = nowIso();
  fileAssetId = randomUUID();
  await db()
    .insertInto("file_assets")
    .values({
      id: fileAssetId,
      path: adultPath,
      size_bytes: 1234,
      mtime: now,
      media_info: null,
      discovered_at: now,
      verified_at: null,
      missing_since: null,
      created_at: now,
      updated_at: now,
      device_id: "1",
      inode: "42",
      link_count: 1,
      quick_hash: null,
      import_quality: null,
      import_revision: null,
      post_processing_until: null,
    })
    .execute();
  await db().updateTable("adult_scenes").set({ file_asset_id: fileAssetId }).where("identity_id", "=", sceneId).execute();

  physicalFileId = randomUUID();
  await db()
    .insertInto("physical_files")
    .values({
      id: physicalFileId,
      device_id: "1",
      inode: "42",
      size_bytes: 1234,
      link_count: 1,
      sample_hash: null,
      first_seen_at: now,
      last_seen_at: now,
    })
    .execute();
  await db()
    .insertInto("ownership_claims")
    .values({
      id: randomUUID(),
      physical_file_id: physicalFileId,
      owner_kind: "library",
      owner_ref: fileAssetId,
      path: adultPath,
      active: 1,
      created_at: now,
      removed_at: null,
    })
    .execute();

  // a notification incident and an attention incident about the adult item
  await db()
    .insertInto("notification_incidents")
    .values({
      id: randomUUID(),
      fingerprint: "adult-canary",
      rule_id: "rule-x",
      target_id: "target-x",
      event_class: "IMPORT_COMPLETED",
      severity: "info",
      domain: "adult",
      resource_ref: sceneRef,
      title: CANARY,
      detail: CANARY,
      occurrences: 1,
      first_seen_at: now,
      last_seen_at: now,
      delivered_at: null,
      digest_pending: 0,
      deferred_until: null,
      correlation_id: null,
      privacy_scope: "adult",
    })
    .execute();
  await runtime.attention.raise({
    fingerprint: "adult-canary-attention",
    kind: "adult-canary",
    severity: "warning",
    title: `${CANARY} import failed`,
    detail: CANARY,
    source: "import-recovery",
    affected: { resourceRef: sceneRef },
    explanation: {
      what: "w",
      why: "w",
      impact: "w",
      dataSafety: "w",
      attempted: "w",
      recommended: "w",
    },
  });

  // a monitorable adult source with one discovered item
  adultSourceId = await runtime.monitor.createSource({
    kind: "adult-studio",
    provider: "stashdb",
    locator: "studio-1",
    label: `${CANARY} feed`,
    mode: "review",
    identityRef: null,
  });

  // an adult grab (and its private correlation), adult events and an adult job
  grabId = randomUUID();
  const correlationId = randomUUID();
  await registerPrivateCorrelation(db(), correlationId);
  await db()
    .insertInto("grabs")
    .values({
      id: grabId,
      release_title: CANARY,
      resource_ref: sceneRef,
      indexer_id: null,
      download_client_id: null,
      external_client_job_id: null,
      status: "imported",
      grabbed_at: now,
      completed_at: now,
      import_plan_id: null,
      correlation_id: correlationId,
      stall_strikes: null,
      last_progress: null,
      last_progress_at: null,
      failure_reason: null,
      output_path: null,
      representation_slot: null,
      representation_slot_id: null,
      representation_slot_key: null,
      idempotency_key: null,
    } as never)
    .execute();
  await runtime.events.append("import.completed", { resourceRef: sceneRef, payload: { title: CANARY } });
  await runtime.events.append("grab.created", { correlationId, payload: { title: CANARY } });
  await runtime.engine.enqueue("adult.canary", { title: CANARY }, { resourceRef: sceneRef });

  // public controls: a non-adult incident and grab that carry an ordinary correlation stay visible
  await db()
    .insertInto("notification_incidents")
    .values({
      id: randomUUID(),
      fingerprint: "public-control",
      rule_id: "rule-x",
      target_id: "target-x",
      event_class: "IMPORT_COMPLETED",
      severity: "info",
      domain: "movie",
      resource_ref: `movie:${randomUUID()}`,
      title: "PUBLIC-CONTROL",
      detail: null,
      occurrences: 1,
      first_seen_at: now,
      last_seen_at: now,
      delivered_at: null,
      digest_pending: 0,
      deferred_until: null,
      correlation_id: randomUUID(),
    })
    .execute();
  await db()
    .insertInto("grabs")
    .values({
      id: randomUUID(),
      release_title: "PUBLIC-CONTROL",
      resource_ref: `movie:${randomUUID()}`,
      indexer_id: null,
      download_client_id: null,
      external_client_job_id: null,
      status: "imported",
      grabbed_at: now,
      completed_at: now,
      import_plan_id: null,
      correlation_id: randomUUID(),
      stall_strikes: null,
      last_progress: null,
      last_progress_at: null,
      failure_reason: null,
      output_path: null,
      representation_slot: null,
      representation_slot_id: null,
      representation_slot_key: null,
      idempotency_key: null,
    } as never)
    .execute();

  await call(permittedCookie, "PUT", "/adult/settings", { enabled: false });
}, 120_000);

afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

/** Shared lists: nothing adult in the body. */
const LISTS = [
  "/notifications/incidents",
  "/operations/attention",
  "/monitor/sources",
  "/workbench/roots",
  "/workbench/repairs",
  "/workbench/orphans",
  "/workbench/plans",
  "/workbench/representation-gaps",
  "/workbench/unregistered-media",
  "/ownership/torrent-findings",
  "/operations/analytics",
  "/recovery/problems",
  "/recovery/strikes",
  "/recovery/rehunts",
  "/download-clients/observed",
  "/storage/budget",
  "/library/integrity/naming-drift",
];

/** Per-item adult surfaces that must not exist outside the scope. */
const items = () =>
  [
    ["GET", `/monitor/sources/${adultSourceId}/items`],
    ["POST", `/monitor/sources/${adultSourceId}/pause`, { paused: true }],
    ["POST", `/monitor/sources/${adultSourceId}/backfill`, { kind: "none" }],
    ["GET", "/workbench/browse?rootId=library:adult"],
    ["GET", `/ownership/physical/${physicalFileId}`],
    ["GET", `/library/files/${fileAssetId}/quality`],
    ["GET", `/library/files/${fileAssetId}/release-group`],
    ["GET", `/library/files/${fileAssetId}/custom-formats`],
    ["GET", `/library/files/${fileAssetId}/languages`],
    ["GET", `/library/integrity/corruption/${fileAssetId}/repair-review`],
    ["GET", `/explain?resourceRef=${encodeURIComponent(sceneRef)}`],
  ] as const;

/** Always excluded, even inside the scope: shared art/metadata and the external assistant. */
const always = () =>
  [
    ["GET", `/artwork/poster/${sceneId}`],
    ["GET", `/metadata/${sceneId}/fields/title`],
    ["PUT", `/metadata/${sceneId}/fields/title`, { value: "x" }],
    ["POST", "/assistant/ask", { question: "what is this?", resourceRef: sceneRef }],
  ] as const;

async function expectHidden(cookie: string) {
  for (const url of LISTS) {
    const res = await call(cookie, "GET", url);
    expect(res.statusCode, `${url}: ${res.body}`).toBe(200);
    expect(leaks(res.body), url).toEqual([]);
    expect(res.body, url).not.toContain("library:adult");
  }
  expect((await call(cookie, "GET", "/workbench/restore-rebuild/preflight")).body).not.toContain("library:adult");
  // over-hiding is a bug too: the public controls remain
  expect((await call(cookie, "GET", "/notifications/incidents")).body).toContain("PUBLIC-CONTROL");
  const analytics = (await call(cookie, "GET", "/operations/analytics")).json();
  expect(analytics.byDomain.map((b: { key: string }) => b.key)).toEqual(["movie"]);
  for (const [method, url, payload] of items()) {
    const res = await call(cookie, method, url, payload);
    expect(res.statusCode, `${method} ${url}: ${res.body}`).toBe(404);
    expect(leaks(res.body), url).toEqual([]);
  }
  for (const [method, url, payload] of always()) {
    const res = await call(cookie, method, url, payload);
    expect(res.statusCode, `${method} ${url}: ${res.body}`).toBe(404);
  }
}

describe("adult leak filters (slice 2, part B)", () => {
  it("(a) an administrator without the permission sees nothing adult", async () => {
    await call(permittedCookie, "PUT", "/adult/settings", { enabled: true });
    await expectHidden(plainCookie);
    await call(permittedCookie, "PUT", "/adult/settings", { enabled: false });
  });

  it("(b) a permitted administrator sees nothing adult while the domain is disabled", async () => {
    await expectHidden(permittedCookie);
  });

  it("(c) inside the scope the shared lists show it, the always-excluded surfaces do not", async () => {
    await call(permittedCookie, "PUT", "/adult/settings", { enabled: true });
    try {
      expect((await call(permittedCookie, "GET", "/notifications/incidents")).body).toContain(CANARY);
      const attention = (await call(permittedCookie, "GET", "/operations/attention")).json();
      expect(JSON.stringify(attention.incidents)).toContain(CANARY);
      expect(attention.counts.open).toBeGreaterThan(0);
      expect((await call(permittedCookie, "GET", "/monitor/sources")).body).toContain(adultSourceId);
      expect((await call(permittedCookie, "GET", "/workbench/roots")).body).toContain("library:adult");
      expect((await call(permittedCookie, "GET", "/workbench/restore-rebuild/preflight")).body).toContain(
        "library:adult"
      );
      expect((await call(permittedCookie, "GET", `/monitor/sources/${adultSourceId}/items`)).statusCode).toBe(200);
      const physical = await call(permittedCookie, "GET", `/ownership/physical/${physicalFileId}`);
      expect(physical.statusCode, physical.body).toBe(200);
      expect(physical.body).toContain(fileAssetId);
      const analytics = (await call(permittedCookie, "GET", "/operations/analytics")).json();
      expect(analytics.byDomain.map((b: { key: string }) => b.key)).toContain("adult");
      // the per-file gate opens (whatever the file route itself answers is no longer the privacy 404)
      const quality = await call(permittedCookie, "GET", `/library/files/${fileAssetId}/quality`);
      expect(quality.json().message).not.toBe("Not found");

      for (const [method, url, payload] of always()) {
        const res = await call(permittedCookie, method, url, payload);
        expect(res.statusCode, `${method} ${url}: ${res.body}`).toBe(404);
      }
      // the support bundle never carries adult rows, whoever builds it
      const bundle = await call(permittedCookie, "GET", "/system/support-bundle");
      expect(bundle.statusCode, bundle.body).toBe(200);
      expect(leaks(bundle.body)).toEqual([]);
      expect(bundle.body).not.toContain("adult.canary");
      const direct = JSON.stringify(await buildSupportBundle(db(), config));
      expect(leaks(direct)).toEqual([]);
      expect(direct).not.toContain("adult.");
      expect((JSON.parse(direct) as { library: { grabs: number } }).library.grabs).toBe(1);
    } finally {
      await call(permittedCookie, "PUT", "/adult/settings", { enabled: false });
    }
  });

  it("raises attention incidents for adult refs or private correlations with a privacy scope", async () => {
    const rows = await db().selectFrom("attention_incidents").select(["fingerprint", "privacy_scope"]).execute();
    expect(rows.find((r) => r.fingerprint === "adult-canary-attention")?.privacy_scope).toBe("adult");
    const correlationId = randomUUID();
    await registerPrivateCorrelation(db(), correlationId);
    const id = await runtime.attention.raise({
      fingerprint: "private-correlation-attention",
      kind: "adult-canary",
      severity: "info",
      title: "stalled",
      source: "download-recovery",
      affected: { grabId: "g", correlationId },
      explanation: { what: "w", why: "w", impact: "w", dataSafety: "w", attempted: "w", recommended: "w" },
    });
    const row = await db().selectFrom("attention_incidents").select("privacy_scope").where("id", "=", id).executeTakeFirstOrThrow();
    expect(row.privacy_scope).toBe("adult");
    expect((await runtime.attention.list()).some((i) => i.id === id)).toBe(false);
    expect((await runtime.attention.list({}, { adult: true })).some((i) => i.id === id)).toBe(true);
    // the attention.raised event carries no title for a private incident
    const events = await db().selectFrom("events").select("payload").where("resource_ref", "=", `attention:${id}`).execute();
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) expect(event.payload).not.toContain("stalled");
  });

  it("always excludes adult files from media-server drift and play state", async () => {
    await db()
      .insertInto("root_folders")
      .values({ id: randomUUID(), domain: "movie", path: "/media", label: "media", created_at: nowIso() })
      .execute();
    const listing = async () => ({
      items: [{ title: CANARY, paths: [adultPath], tmdb: null, imdb: null, played: true, lastPlayedAt: null }],
      next: null,
    });
    const drift = await mediaServerDrift(db(), "movie", listing as never);
    expect(leaks(JSON.stringify(drift))).toEqual([]);
    expect(drift.unknownToMediarr.count).toBe(0);
    const other = await mediaServerDrift(db(), "movie", (async () => ({
      items: [{ title: CANARY, paths: ["/media/adult/other.mkv"], tmdb: null, imdb: null, played: true, lastPlayedAt: null }],
      next: null,
    })) as never, [], { privateRoots: ["/media/adult"] });
    expect(other.unknownToMediarr.count).toBe(0);
    const integrationId = randomUUID();
    const played = await recordMediaServerPlayStates(db(), integrationId, "movie", listing as never);
    expect(played.recorded).toBe(0);
    expect(
      await db().selectFrom("media_server_play_states").selectAll().where("file_asset_id", "=", fileAssetId).execute()
    ).toEqual([]);
  });
});

describe("adult notification fan-out", () => {
  it("normalizes adult events to the adult domain with a generic title and no detail", () => {
    const normalized = normalizeEvent({
      type: "import.completed",
      resourceRef: "adult-scene:00000000-0000-0000-0000-000000000001",
      occurredAt: nowIso(),
      payload: { title: CANARY, reason: CANARY, format: "1080p" },
    });
    expect(normalized).toMatchObject({
      domain: "adult",
      title: EVENT_CLASSES.IMPORT_COMPLETED.label,
      detail: null,
      representation: null,
    });
    expect(JSON.stringify(normalized)).not.toContain(CANARY);
    // other domains are unchanged
    expect(
      normalizeEvent({ type: "import.completed", resourceRef: "movie:00000000-0000-0000-0000-000000000001", occurredAt: nowIso() })
        ?.domain
    ).toBe("movie");
  });

  it("delivers an adult event only to a rule naming the domain, and only when opted in", async () => {
    const now = nowIso();
    const targetId = randomUUID();
    await db()
      .insertInto("notification_targets")
      .values({
        id: targetId,
        kind: "webhook",
        name: "hook",
        settings: "{}",
        events: "[]",
        enabled: 1,
        created_at: now,
        updated_at: now,
        health: "unknown",
        last_success_at: null,
        last_failure_at: null,
        last_error: null,
        consecutive_failures: 0,
      } as never)
      .execute();
    const rule = (id: string, domains: string[]) => ({
      id,
      target_id: targetId,
      name: id,
      enabled: 1,
      priority: 1,
      event_classes: "[]",
      min_severity: "info",
      domains: JSON.stringify(domains),
      user_id: null,
      quiet_hours: null,
      quiet_hours_bypass_critical: 0,
      group_window_seconds: 0,
      digest: 0,
      created_at: now,
      updated_at: now,
    });
    await db().insertInto("notification_rules").values([rule("all-domains", []), rule("adult-only", ["adult"])]).execute();
    const router = new NotificationRouter(db());
    const event = normalizeEvent({
      type: "import.completed",
      resourceRef: sceneRef,
      occurredAt: now,
      payload: { title: CANARY },
    })!;

    const off = await router.route(event);
    expect(off.decisions).toEqual([]);
    expect(off.rejected.map((r) => r.ruleId).sort()).toEqual(["adult-only", "all-domains"]);

    await db()
      .insertInto("app_settings")
      .values({ key: NotificationRouter.ADULT_NOTIFICATIONS_KEY, value: "1", updated_at: now })
      .execute();
    const on = await router.route(event);
    expect(on.decisions.map((d) => d.ruleId)).toEqual(["adult-only"]);
    const incident = await db()
      .selectFrom("notification_incidents")
      .selectAll()
      .where("id", "=", on.decisions[0]!.incidentId)
      .executeTakeFirstOrThrow();
    expect(incident.privacy_scope).toBe("adult");
    expect(incident.title).toBe(EVENT_CLASSES.IMPORT_COMPLETED.label);
    expect(incident.detail).toBeNull();

    // a private correlation without an adult ref is still routed as the adult domain
    const correlationId = randomUUID();
    await registerPrivateCorrelation(db(), correlationId);
    const refless = await router.route({ ...event, resourceRef: null, domain: null, correlationId, title: CANARY, detail: CANARY });
    expect(refless.event).toMatchObject({ domain: "adult", detail: null });
    expect(JSON.stringify(refless.event)).not.toContain(CANARY);
  });
});

describe("request-log redaction", () => {
  it("drops the whole query string of adult API requests", () => {
    expect(redactUrlSecrets(`/api/v1/adult/items?q=${CANARY}&studio=x`)).toBe("/api/v1/adult/items");
    expect(redactUrlSecrets("/api/v1/adult?x=1")).toBe("/api/v1/adult");
    expect(redactUrlSecrets("/api/v1/adultish?x=1")).toBe("/api/v1/adultish?x=1");
    expect(redactUrlSecrets("/api/v1/search?title=Dune&token=abc")).toBe("/api/v1/search?title=Dune&token=[REDACTED]");
  });
});
