import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "@mediarr/config";
import { afterEach, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  BookRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import { JobEngine } from "@mediarr/jobs";
import { MonitorEngine } from "@mediarr/monitoring";
import {
  creatorFollowPreviewSchema,
  type CreatorFollowEntry,
} from "@mediarr/contracts/requests/creator-follow";
import { CreatorFollowService } from "./creatorFollow.js";
import { ensureDefaultPolicies } from "./policy.js";
import { createRuntime } from "./runtime.js";
import { buildApp } from "../app.js";
const contexts: TestDbContext[] = [];
afterEach(async () => {
  for (const context of contexts.splice(0)) await context.cleanup();
});
it("FE015 actual API reads in Observe, refuses writes there, and withholds provider review after late session revocation", async () => {
  const f = await fixture(false),
    dir = mkdtempSync(path.join(tmpdir(), "mediarr-creator-follow-")),
    runtime = createRuntime(f.db, { dataDir: dir });
  runtime.creatorFollow = f.service;
  const app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: f.handle,
    runtime,
  });
  try {
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "creator-admin", password: "correct-horse-battery" },
    });
    expect(setup.statusCode, setup.body).toBe(200);
    const headers = {
      cookie: `mediarr_session=${setup.cookies.find((row) => row.name === "mediarr_session")!.value}`,
    };
    const mode = async (value: string) =>
      f.db
        .insertInto("app_settings")
        .values({ key: "runtime.denyAllSideEffects", value, updated_at: nowIso() })
        .onConflict((oc) => oc.column("key").doUpdateSet({ value }))
        .execute();
    await mode("1");
    const selection = {
      identity: { provider: "tmdb", personId: "11", role: "director", domain: "movie" },
      representationProfileId: f.profile,
    };
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/creator-follows/preview",
      headers,
      payload: selection,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    const preview = response.json();
    const body = {
      selection: preview.selection,
      expectedRevision: preview.expectedRevision,
      reviewToken: preview.reviewToken,
      expiresAt: preview.expiresAt,
      enabled: true,
    };
    const refused = await app.inject({
      method: "PUT",
      url: "/api/v1/creator-follows",
      headers,
      payload: body,
    });
    expect(refused.statusCode, refused.body).toBe(503);
    expect(await f.db.selectFrom("monitorable_sources").selectAll().execute()).toEqual([]);
    await mode("0");
    const saved = await app.inject({
      method: "PUT",
      url: "/api/v1/creator-follows",
      headers,
      payload: body,
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const actor = await f.db
      .selectFrom("users")
      .select("id")
      .where("username", "=", "creator-admin")
      .executeTakeFirstOrThrow();
    f.setOnPerson(async () => {
      await f.db.deleteFrom("sessions").where("user_id", "=", actor.id).execute();
    });
    const revoked = await app.inject({
      method: "POST",
      url: "/api/v1/creator-follows/preview",
      headers,
      payload: selection,
    });
    expect(revoked.statusCode, revoked.body).toBe(403);
    expect(revoked.body).not.toContain("reviewToken");
    expect(revoked.headers["cache-control"]).toBe("no-store");
    expect(await f.db.selectFrom("monitorable_sources").select("id").execute()).toHaveLength(1);
    expect(await f.db.selectFrom("movies").selectAll().execute()).toEqual([]);
  } finally {
    await app.close();
    await runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
async function fixture(createActor = true) {
  const context = await createSqliteTestDb();
  contexts.push(context);
  const db = context.handle.db,
    actorId = randomUUID(),
    at = nowIso();
  if (createActor)
    await db
      .insertInto("users")
      .values({
        id: actorId,
        username: actorId,
        password_hash: "unused-fixture-hash",
        role: "admin",
        created_at: at,
        updated_at: at,
        disabled_at: null,
      })
      .execute();
  await ensureDefaultPolicies(db);
  const quality = (await db.selectFrom("quality_profiles").select("id").executeTakeFirstOrThrow())
    .id;
  const root = await new RootFolderRepository(db).create({
    domain: "movie",
    path: "/fixture/movies",
    label: "Movies",
  });
  const profile = await new RepresentationProfileRepository(db).create({
    name: "Reviewed movie setup",
    domain: "movie",
    isDefault: true,
    slots: [
      {
        key: "main",
        label: "Main",
        qualityProfileId: quality,
        rootFolderId: root,
        clientTag: null,
        required: true,
      },
    ],
  });
  let allowed = true,
    bookRoot = "/fixture/books";
  let onPerson: (() => Promise<void>) | undefined;
  let entries: CreatorFollowEntry[] = [
    {
      providerId: "501",
      domain: "movie",
      title: "Announced movie",
      date: null,
      year: null,
      adult: false,
      announcement: "unknown",
    },
  ];
  const service = new CreatorFollowService(db, {
    engine: new JobEngine(db),
    authorize: async () => allowed,
    bookLibraryRoot: () => bookRoot,
    schedule: async (_provider, _priority, work, signal) => {
      signal?.throwIfAborted();
      return work();
    },
    tmdb: {
      searchCreators: async () => ({
        results: [{ personId: "11", name: "Reviewed director", knownFor: "Directing" }],
        moreResults: "no",
      }),
      creatorPerson: async (id) => {
        await onPerson?.();
        return { personId: id, name: "Reviewed director", adult: false };
      },
      creatorCredits: async () => entries,
      creatorTitleEvidence: async (_domain, id) => ({
        ...entries.find((entry) => entry.providerId === id)!,
        announcement: "planned",
      }),
    },
    openlibrary: {
      searchCreators: async () => ({ results: [], moreResults: "no" }),
      creatorAuthor: async (personId) => ({ personId, name: "Reviewed author", adult: null }),
      creatorAuthorWorks: async () => ({
        entries: [
          {
            providerId: "OL501W",
            domain: "book",
            title: "Announced work",
            date: null,
            year: new Date().getUTCFullYear() + 1,
            adult: null,
            announcement: "future-year",
          },
        ],
        nextOffset: 0,
      }),
    },
  });
  const monitor = new MonitorEngine(db, { onAcquire: (input) => service.materialize(input) });
  monitor.register(service.provider);
  return {
    db,
    handle: context.handle,
    actorId,
    quality,
    profile,
    root,
    service,
    monitor,
    setAllowed: (value: boolean) => {
      allowed = value;
    },
    setOnPerson: (value: (() => Promise<void>) | undefined) => {
      onPerson = value;
    },
    setRoot: (value: string) => {
      bookRoot = value;
    },
    setEntries: (value: CreatorFollowEntry[]) => {
      entries = value;
    },
  };
}
async function follow(f: Awaited<ReturnType<typeof fixture>>, selection: unknown) {
  const preview = await f.service.preview(selection, f.actorId);
  expect(creatorFollowPreviewSchema.safeParse(preview).success).toBe(true);
  const ack = await f.service.save(
    {
      selection: preview.selection,
      expectedRevision: preview.expectedRevision,
      reviewToken: preview.reviewToken,
      expiresAt: preview.expiresAt,
      enabled: true,
    },
    f.actorId
  );
  return ack;
}
it("FE015 uses durable monitor intents for exact planned movies, preserving unknown dates and existing monitoring", async () => {
  const f = await fixture();
  await follow(f, {
    identity: { provider: "tmdb", personId: "11", role: "director", domain: "movie" },
    representationProfileId: f.profile,
  });
  const report = await f.monitor.tick();
  expect(
    report.acquired,
    JSON.stringify(await f.db.selectFrom("monitor_acquisitions").selectAll().execute())
  ).toBe(1);
  const movie = await f.db.selectFrom("movies").selectAll().executeTakeFirstOrThrow();
  expect(movie.monitored).toBe(1);
  expect(movie.year).toBeNull();
  expect(
    (
      await f.db
        .selectFrom("external_aliases")
        .selectAll()
        .where("identity_id", "=", movie.identity_id)
        .execute()
    ).map((alias) => [alias.provider, alias.namespace, alias.value])
  ).toEqual([["tmdb", "movie", "501"]]);
  expect(await f.db.selectFrom("jobs").select(["type", "resource_ref"]).execute()).toEqual([
    { type: "library.enrich", resource_ref: `movie:${movie.identity_id}` },
  ]);
  await f.db
    .updateTable("movies")
    .set({ monitored: 0 })
    .where("identity_id", "=", movie.identity_id)
    .execute();
  const source = await f.db.selectFrom("monitorable_sources").selectAll().executeTakeFirstOrThrow(),
    item = await f.db.selectFrom("discovered_items").selectAll().executeTakeFirstOrThrow();
  await f.service.materialize({
    source,
    item: { externalId: item.external_id, title: item.title, metadata: JSON.parse(item.metadata) },
    discoveredItemId: item.id,
  });
  expect(
    (await f.db.selectFrom("movies").select("monitored").executeTakeFirstOrThrow()).monitored
  ).toBe(0);
  expect(await f.db.selectFrom("movies").select("identity_id").execute()).toHaveLength(1);
});
it("FE015 holds drift, Observe and demoted owners before any native title or job registration", async () => {
  const f = await fixture();
  const ack = await follow(f, {
    identity: { provider: "tmdb", personId: "11", role: "actor", domain: "movie" },
    representationProfileId: f.profile,
  });
  f.setAllowed(false);
  expect((await f.monitor.tick()).acquired).toBe(0);
  expect(await f.db.selectFrom("movies").selectAll().execute()).toEqual([]);
  f.setAllowed(true);
  await f.db
    .updateTable("root_folders")
    .set({ path: "/fixture/moved" })
    .where("id", "=", f.root)
    .execute();
  const source = await f.db
      .selectFrom("monitorable_sources")
      .selectAll()
      .where("id", "=", ack.sourceId)
      .executeTakeFirstOrThrow(),
    item = await f.db.selectFrom("discovered_items").selectAll().executeTakeFirstOrThrow(),
    input = {
      source,
      item: {
        externalId: item.external_id,
        title: item.title,
        metadata: JSON.parse(item.metadata),
      },
      discoveredItemId: item.id,
    };
  expect((await f.service.materialize(input)).acquired).toBe(false);
  await f.db
    .updateTable("root_folders")
    .set({ path: "/fixture/movies" })
    .where("id", "=", f.root)
    .execute();
  await f.db.updateTable("users").set({ role: "user" }).where("id", "=", f.actorId).execute();
  await expect(f.service.materialize(input)).rejects.toThrow("administrator");
  expect(await f.db.selectFrom("movies").selectAll().execute()).toEqual([]);
  expect(await f.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
});
it("FE015 requires an already monitored exact author, then creates future-year work/formats without touching existing children", async () => {
  const f = await fixture(),
    authorId = await new BookRepository(f.db).createAuthor({
      name: "Reviewed author",
      monitored: false,
    });
  const old = await new BookRepository(f.db).addWork(authorId, {
    title: "Existing child",
    firstPublishedYear: 2000,
  });
  const selection = {
    identity: {
      provider: "openlibrary",
      personId: "OL11A",
      role: "author",
      domain: "book",
      authorIdentityId: authorId,
    },
    representationProfileId: null,
    formats: [{ format: "epub", qualityProfileId: f.quality }],
  };
  const held = await f.service.preview(selection, f.actorId);
  expect(held.heldReason).toBe("author-monitoring-off");
  await expect(
    f.service.save(
      {
        selection: held.selection,
        expectedRevision: held.expectedRevision,
        reviewToken: held.reviewToken,
        expiresAt: held.expiresAt,
        enabled: true,
      },
      f.actorId
    )
  ).rejects.toThrow("existing native monitoring");
  expect(
    (
      await f.db
        .selectFrom("authors")
        .select("monitored")
        .where("identity_id", "=", authorId)
        .executeTakeFirstOrThrow()
    ).monitored
  ).toBe(0);
  await f.db
    .updateTable("authors")
    .set({ monitored: 1 })
    .where("identity_id", "=", authorId)
    .execute();
  await follow(f, selection);
  const report = await f.monitor.tick();
  expect(
    report.acquired,
    JSON.stringify(await f.db.selectFrom("monitor_acquisitions").selectAll().execute())
  ).toBe(1);
  const works = await f.db.selectFrom("works").selectAll().execute();
  expect(works).toHaveLength(2);
  expect(works.find((row) => row.identity_id === old)?.monitored).toBe(1);
  const added = works.find((row) => row.identity_id !== old)!;
  expect(added.author_identity_id).toBe(authorId);
  expect(added.first_published_year).toBe(new Date().getUTCFullYear() + 1);
  expect(
    await f.db
      .selectFrom("book_format_targets")
      .select(["format", "monitored"])
      .where("work_identity_id", "=", added.identity_id)
      .execute()
  ).toEqual([{ format: "epub", monitored: 1 }]);
  expect(
    (
      await f.db
        .selectFrom("metadata_fields")
        .select("value")
        .where("identity_id", "=", added.identity_id)
        .where("field", "=", "creatorFollowAnnouncement")
        .executeTakeFirstOrThrow()
    ).value
  ).toContain('"date":null');
});
