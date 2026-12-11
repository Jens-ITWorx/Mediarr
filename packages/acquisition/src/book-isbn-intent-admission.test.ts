import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { nowIso, sql, type Db, type IndexersTable } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { BookMonitoringService } from "@mediarr/books";
import {
  AdapterRegistry,
  ClientRouter,
  capabilityTable,
  type DownloadClientAdapter,
} from "@mediarr/download-clients";
import { SearchPlanner, type IndexerClient, type RawRelease } from "@mediarr/indexers";
import { EventLog } from "@mediarr/jobs";
import { mintTestCapability } from "@mediarr/effects/testing";
import type { DecisionPolicy } from "@mediarr/release-engine";
import { AcquisitionOrchestrator } from "./index.js";

const ISBN = "9780306406157",
  OTHER = "9780765326355";
const policy: DecisionPolicy = {
  profileId: "books",
  allowedQualities: [],
  cutoff: "WEBDL-1080p",
  upgradesAllowed: true,
  minFormatScore: 0,
  cutoffFormatScore: null,
  formatScores: {},
  sizeLimits: {},
  minimumSeeders: 1,
  delay: {
    preferredProtocol: "either",
    torrentDelayMinutes: 0,
    usenetDelayMinutes: 0,
    bypassAboveFormatScore: null,
  },
  formats: [],
};

describe.each(await testDialects())(
  "durable Book ISBN intent admission [$name]",
  ({ name, create }) => {
    let ctx: TestDbContext, db: Db, editionId: string, resourceRef: string, targetId: string;
    let orchestrator: AcquisitionOrchestrator, row: IndexersTable, release: RawRelease;
    let activePolicy: DecisionPolicy, fetchBoundary: (() => Promise<void>) | undefined;
    let dispatch: Mock<DownloadClientAdapter["add"]>, events: EventLog;
    beforeEach(async () => {
      ctx = await create();
      db = ctx.handle.db;
      const books = new BookRepository(db);
      const workId = await books.addWork(await books.createAuthor({ name: "Fixture Author" }), {
        title: "Fixture Title",
      });
      editionId = await books.addEdition(workId, { kind: "ebook", isbn: ISBN });
      const targets = await new BookMonitoringService(db).setTargets(workId, [
        { format: "epub", editionId },
      ]);
      targetId = targets[0]!.id;
      resourceRef = `book-edition:${editionId}`;
      const now = nowIso();
      row = {
        id: randomUUID(),
        name: "Fixture indexer",
        protocol: "torznab",
        enabled: 1,
        priority: 0,
        url: "https://fixture.invalid",
        api_key: null,
        categories: "[]",
        definition_id: null,
        settings: "{}",
        request_delay_ms: null,
        rate_limit_per_hour: null,
        query_limit_per_day: null,
        grab_limit_per_day: null,
        minimum_seeders: null,
        seed_ratio: null,
        seed_time_minutes: null,
        pack_seed_time_minutes: null,
        proxy: null,
        created_at: now,
        updated_at: now,
      };
      await db.insertInto("indexers").values(row).execute();
      release = {
        indexerId: row.id,
        indexerName: row.name,
        title: "Fixture Author - Fixture Title [EPUB]",
        guid: randomUUID(),
        downloadUrl: "https://fixture.invalid/release.torrent",
        magnetUrl: null,
        infohash: "a".repeat(40),
        sizeBytes: 4 * 1024 ** 2,
        publishDate: new Date().toISOString(),
        seeders: 20,
        leechers: 0,
        categories: [7020],
        flags: [],
      };
      const client: IndexerClient = {
        fetchCapabilities: async () => ({
          search: { available: true, params: ["q"] },
          tvSearch: { available: false, params: [] },
          movieSearch: { available: false, params: [] },
          musicSearch: { available: false, params: [] },
          bookSearch: { available: true, params: ["q"] },
          categories: [7020],
        }),
        search: async () => [release],
      };
      dispatch = vi.fn<DownloadClientAdapter["add"]>(async () => ({ externalId: "fixture-download" }));
      const adapter: DownloadClientAdapter = {
        kind: "isbn-fixture",
        capabilities: capabilityTable("torrent"),
        testConnection: async () => ({ ok: true }),
        add: dispatch,
        getJobs: async () => [],
      };
      const registry = new AdapterRegistry();
      registry.register(adapter);
      await db
        .insertInto("download_clients")
        .values({
          id: "client",
          name: "Fixture client",
          kind: adapter.kind,
          enabled: 1,
          priority: 0,
          host: null,
          port: null,
          use_ssl: 0,
          url_base: null,
          username: null,
          password: null,
          api_key: null,
          category: null,
          settings: "{}",
          created_at: now,
          updated_at: now,
        })
        .execute();
      activePolicy = policy;
      fetchBoundary = undefined;
      events = new EventLog(db);
      orchestrator = new AcquisitionOrchestrator({
        db,
        planner: new SearchPlanner(db, () => client),
        clientRouter: new ClientRouter(db, registry),
        events,
        loadCurrentBookPolicy: async () => activePolicy,
        fetchReleaseFile: async () => {
          await fetchBoundary?.();
          return new Uint8Array();
        },
        acquisitionCapability: async () =>
          mintTestCapability("ACQUISITION", "fixture.add", "normal"),
        filesystemWriteCapability: async () => null,
        resolveDownloadOutputPath: async () => null,
        libraryRoots: { movie: "/unused", series: "/unused" },
        importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
      });
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      await ctx.cleanup();
    });
    const acquire = () => orchestrator.acquireBook(resourceRef, "epub", targetId, true);
    const drift = () =>
      db.updateTable("book_editions").set({ isbn: OTHER }).where("id", "=", editionId).execute();
    const intents = async () => ({
      grabs: await db.selectFrom("grabs").selectAll().execute(),
      delays: await db.selectFrom("acquisition_delays").selectAll().execute(),
      seeds: await db.selectFrom("seed_contracts").selectAll().execute(),
    });
    async function trigger(table: "grabs" | "acquisition_delays") {
      if (name === "sqlite") {
        await sql
          .raw(
            `create trigger isbn_drift before insert on ${table} begin
        update book_editions set isbn = '${OTHER}' where id = '${editionId}'; end`
          )
          .execute(db);
      } else {
        await sql
          .raw(
            `create function isbn_drift() returns trigger language plpgsql as $$ begin
        update book_editions set isbn = '${OTHER}' where id = '${editionId}'; return NEW; end $$`
          )
          .execute(db);
        await sql
          .raw(
            `create trigger isbn_drift before insert on ${table} for each row execute function isbn_drift()`
          )
          .execute(db);
      }
    }
    it("keeps a valid existing-Edition acquisition and its idempotent durable grab", async () => {
      expect((await acquire()).grabbed).toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect((await intents()).grabs).toHaveLength(1);
      expect((await acquire()).grabbed).toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect((await intents()).grabs).toHaveLength(1);
    });
    it("FE099 preserves native book intent guards and stops delegated authority revoked during fetch", async () => {
      let allowed = true;
      fetchBoundary = async () => { allowed = false; };
      const result = await orchestrator.acquireBook(resourceRef, "epub", targetId, true, { beforeGrab: async () => allowed });
      expect(result.grabbed).toBe(false);
      expect(dispatch).not.toHaveBeenCalled();
      const persisted = await intents();
      expect(persisted.grabs).toHaveLength(1);
      expect(persisted.grabs[0]!.status).toBe("abandoned");
      expect(persisted.delays).toEqual([]);
      expect(persisted.seeds).toEqual([]);
    });
    it("refuses ISBN drift during release fetch without any durable grab or dispatch", async () => {
      fetchBoundary = async () => {
        await drift();
      };
      expect((await acquire()).grabbed).toBe(false);
      expect(dispatch).not.toHaveBeenCalled();
      expect(await intents()).toEqual({ grabs: [], delays: [], seeds: [] });
    });
    it("rolls back ISBN drift inside actual durable grab insertion before dispatch", async () => {
      await trigger("grabs");
      expect((await acquire()).grabbed).toBe(false);
      expect(dispatch).not.toHaveBeenCalled();
      expect(await intents()).toEqual({ grabs: [], delays: [], seeds: [] });
      expect(
        (
          await db
            .selectFrom("book_editions")
            .select("isbn")
            .where("id", "=", editionId)
            .executeTakeFirstOrThrow()
        ).isbn
      ).toBe(ISBN);
    });
    it("persists a current delayed intent without dispatch", async () => {
      activePolicy = { ...policy, delay: { ...policy.delay!, torrentDelayMinutes: 60 } };
      const result = await acquire();
      expect(result.grabbed).toBe(false);
      expect(result.pendingUntil).toBeDefined();
      expect((await intents()).delays).toHaveLength(1);
      expect(dispatch).not.toHaveBeenCalled();
    });
    it("refuses stale ISBN at delay persistence rather than trusting the earlier beforeGrab callback", async () => {
      activePolicy = { ...policy, delay: { ...policy.delay!, torrentDelayMinutes: 60 } };
      const append = events.append.bind(events);
      vi.spyOn(events, "append").mockImplementation(async (...args) => {
        const result = await append(...args);
        if (args[0] === "decision.made") await drift();
        return result;
      });
      expect((await acquire()).grabbed).toBe(false);
      expect(await intents()).toEqual({ grabs: [], delays: [], seeds: [] });
      expect(dispatch).not.toHaveBeenCalled();
    });
    it("rolls back drift inside actual durable delay insertion", async () => {
      activePolicy = { ...policy, delay: { ...policy.delay!, torrentDelayMinutes: 60 } };
      await trigger("acquisition_delays");
      expect((await acquire()).grabbed).toBe(false);
      expect(await intents()).toEqual({ grabs: [], delays: [], seeds: [] });
      expect(
        (
          await db
            .selectFrom("book_editions")
            .select("isbn")
            .where("id", "=", editionId)
            .executeTakeFirstOrThrow()
        ).isbn
      ).toBe(ISBN);
      expect(dispatch).not.toHaveBeenCalled();
    });
  }
);
