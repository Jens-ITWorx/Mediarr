import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, type IndexersTable } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { BookMonitoringService } from "@mediarr/books";
import {
  capabilityTable,
  type ClientJob,
  type DownloadClientAdapter,
} from "@mediarr/download-clients";
import { type IndexerClient, type RawRelease } from "@mediarr/indexers";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { ensureDefaultPolicies, loadDefaultPolicy } from "./services/policy.js";

const BOOK_AUTHOR = "Interactive Policy Author";
const BOOK_TITLE = "Interactive Policy Work";
const BOOK_YEAR = 2016;

class SyntheticBookClient implements DownloadClientAdapter {
  readonly kind = "interactive-book-policy-fixture";
  readonly capabilities = capabilityTable("torrent", {});
  readonly additions: string[] = [];

  async testConnection() {
    return { ok: true };
  }

  async add(_capability: unknown, _config: unknown, input: { releaseTitle?: string }) {
    this.additions.push(input.releaseTitle ?? "");
    return { externalId: randomUUID() };
  }

  async getJobs(): Promise<ClientJob[]> {
    return [];
  }
}

function syntheticRelease(format: "epub" | "mobi"): RawRelease {
  const title = `${BOOK_AUTHOR} - ${BOOK_TITLE} (${BOOK_YEAR}) (${format}) - FIXTURE`;
  return {
    indexerId: "interactive-book-policy-indexer",
    indexerName: "Synthetic Book Policy Indexer",
    title,
    guid: randomUUID(),
    downloadUrl: null,
    magnetUrl: `magnet:?xt=urn:btih:${"ab".repeat(20)}`,
    infohash: "ab".repeat(20),
    sizeBytes: 8 * 1024 ** 2,
    publishDate: new Date(Date.now() - 5 * 60_000).toISOString(),
    seeders: 30,
    leechers: 1,
    categories: [7000, 7020],
    flags: [],
    protocol: "torrent",
  };
}

for (const dialect of await testDialects()) {
  describe(`Book interactive profile enforcement [${dialect.name}]`, () => {
    async function fixture(
      options: { defaultMinimumScore?: number; assignedProfile?: "strict" | null } = {}
    ) {
      const ctx: TestDbContext = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-book-interactive-policy-"));
      const db = ctx.handle.db;
      await ensureDefaultPolicies(db);
      const defaultPolicy = await loadDefaultPolicy(db);
      if (options.defaultMinimumScore !== undefined) {
        await db
          .updateTable("quality_profiles")
          .set({ min_format_score: options.defaultMinimumScore })
          .where("id", "=", defaultPolicy.profileId)
          .execute();
      }
      const defaultProfileId = defaultPolicy.profileId;
      const sourceProfile = await db
        .selectFrom("quality_profiles")
        .selectAll()
        .where("id", "=", defaultProfileId)
        .executeTakeFirstOrThrow();
      const strictProfileId = randomUUID();
      await db
        .insertInto("quality_profiles")
        .values({
          ...sourceProfile,
          id: strictProfileId,
          name: "Synthetic strict Book profile",
          min_format_score: 1,
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();

      const scriptedIndexer: IndexerClient = {
        async fetchCapabilities() {
          return {
            search: { available: true, params: ["q"] },
            movieSearch: { available: false, params: [] },
            tvSearch: { available: false, params: [] },
            musicSearch: { available: false, params: [] },
            bookSearch: { available: true, params: ["q"] },
            categories: [7000, 7020],
          };
        },
        async search() {
          return [syntheticRelease(activeFormat)];
        },
      };
      let activeFormat: "epub" | "mobi" = "epub";
      const client = new SyntheticBookClient();
      const config = loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: dir,
        MEDIARR_LOG_LEVEL: "error",
      });
      const runtime: Runtime = createRuntime(db, {
        dataDir: dir,
        appConfig: config,
        testIndexerClient: scriptedIndexer,
        testDownloadAdapter: client,
      });
      const app = await buildApp({
        config,
        dbHandle: ctx.handle,
        runtime,
        webDistDir: path.join(dir, "no-dist"),
      });
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${address.port}`;
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "interactive-policy-test" },
      });
      const cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;

      const indexer: IndexersTable = {
        id: "interactive-book-policy-indexer",
        name: "Synthetic Book Policy Indexer",
        protocol: "torznab",
        enabled: 1,
        priority: 0,
        url: "https://synthetic.invalid/api",
        api_key: null,
        categories: JSON.stringify([7000, 7020]),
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
        created_at: nowIso(),
        updated_at: nowIso(),
      };
      await db.insertInto("indexers").values(indexer).execute();
      await db
        .insertInto("download_clients")
        .values({
          id: "interactive-book-policy-client",
          name: "Synthetic Book Policy Client",
          kind: client.kind,
          enabled: 1,
          priority: 0,
          host: "synthetic.invalid",
          port: 1,
          use_ssl: 0,
          url_base: null,
          username: null,
          password: null,
          api_key: null,
          category: null,
          settings: "{}",
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();

      const books = new BookRepository(db);
      const authorId = await books.createAuthor({ name: BOOK_AUTHOR });
      const workId = await books.addWork(authorId, {
        title: BOOK_TITLE,
        firstPublishedYear: BOOK_YEAR,
      });
      const monitoring = new BookMonitoringService(db);
      const [target] = await monitoring.setTargets(workId, [
        {
          format: "epub",
          qualityProfileId: options.assignedProfile === null ? null : strictProfileId,
        },
      ]);

      async function preview(
        format: "epub" | "mobi" = "epub",
        resourceRef = `book-work:${workId}`
      ) {
        activeFormat = format;
        const url = new URL("/api/v1/search/interactive/stream", baseUrl);
        url.searchParams.set("resourceRef", resourceRef);
        url.searchParams.set("fresh", "true");
        url.searchParams.set("representationTag", format);
        url.searchParams.set("representationSlotKey", format);
        const response = await fetch(url, { headers: { cookie } });
        const body = await response.text();
        expect(response.status, body).toBe(200);
        const line = body
          .split("\n")
          .find((value) => value.startsWith("data: ") && value.includes('"candidates"'));
        expect(line, body).toBeTruthy();
        return JSON.parse(line!.slice("data: ".length)) as {
          attemptId: string;
          snapshotId: string;
          candidates: {
            groupKey: string;
            title: string;
            accepted: boolean;
            rejections: string[];
          }[];
        };
      }

      async function select(
        attemptId: string,
        groupKey: string,
        format: "epub" | "mobi" = "epub",
        resourceRef = `book-work:${workId}`
      ) {
        return app.inject({
          method: "POST",
          url: "/api/v1/search/acquire-candidate",
          headers: { cookie },
          payload: {
            resourceRef,
            groupKey,
            attemptId,
            representationTag: format,
            representationSlotKey: format,
          },
        });
      }

      return {
        db,
        app,
        runtime,
        client,
        workId,
        target: target!,
        strictProfileId,
        defaultProfileId,
        preview,
        select,
        async close() {
          await runtime.stop();
          await app.close();
          await ctx.cleanup();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    }

    it("previews candidates using the selected Book target profile rather than the global default", async () => {
      const f = await fixture();
      try {
        const evaluated = await f.preview();
        expect(evaluated.candidates).toHaveLength(1);
        expect(evaluated.candidates[0]).toMatchObject({
          accepted: false,
          rejections: expect.arrayContaining([expect.stringMatching(/format score.*minimum 1/i)]),
        });
        const snapshot = await f.db
          .selectFrom("decision_snapshots")
          .select("profile_id")
          .where("id", "=", evaluated.snapshotId)
          .executeTakeFirstOrThrow();
        expect(snapshot.profile_id).toBe(f.strictProfileId);
        expect(snapshot.profile_id).not.toBe(f.defaultProfileId);
      } finally {
        await f.close();
      }
    });

    it.each(["target replacement", "assignment change", "default-policy drift"] as const)(
      "refuses a candidate after %s since preview without dispatching externally",
      async (change) => {
        const f = await fixture({
          ...(change === "default-policy drift"
            ? { defaultMinimumScore: 1, assignedProfile: null }
            : {}),
        });
        try {
          const evaluated = await f.preview();
          expect(evaluated.candidates[0]).toMatchObject({ accepted: false });

          if (change === "target replacement") {
            await f.runtime.bookMonitoring.setTargets(f.workId, [
              { format: "epub", qualityProfileId: null },
            ]);
          } else if (change === "assignment change") {
            await f.db
              .updateTable("book_format_targets")
              .set({ quality_profile_id: null })
              .where("id", "=", f.target.id)
              .execute();
          } else {
            await f.db
              .updateTable("quality_profiles")
              .set({ min_format_score: 0 })
              .where("id", "=", f.defaultProfileId)
              .execute();
          }

          const grabsBefore = await f.db.selectFrom("grabs").selectAll().execute();
          const selected = await f.select(evaluated.attemptId, evaluated.candidates[0]!.groupKey);
          expect(selected.statusCode, selected.body).toBe(409);
          expect(await f.db.selectFrom("grabs").selectAll().execute()).toEqual(grabsBefore);
          expect(f.client.additions).toEqual([]);
        } finally {
          await f.close();
        }
      }
    );

    it("uses the current default profile for an ad hoc format without a Book target", async () => {
      const f = await fixture();
      try {
        const evaluated = await f.preview("mobi");
        expect(evaluated.candidates).toHaveLength(1);
        expect(evaluated.candidates[0]).toMatchObject({ accepted: true, rejections: [] });
        const snapshot = await f.db
          .selectFrom("decision_snapshots")
          .select("profile_id")
          .where("id", "=", evaluated.snapshotId)
          .executeTakeFirstOrThrow();
        expect(snapshot.profile_id).toBe(f.defaultProfileId);
        const selected = await f.select(
          evaluated.attemptId,
          evaluated.candidates[0]!.groupKey,
          "mobi"
        );
        expect(selected.json()).toMatchObject({ status: "grabbed" });
        expect(f.client.additions).toHaveLength(1);
      } finally {
        await f.close();
      }
    });

    it("refuses a cached candidate after only the pinned ISBN changes", async () => {
      const f = await fixture();
      try {
        await f.db
          .updateTable("quality_profiles")
          .set({ min_format_score: 0 })
          .where("id", "=", f.strictProfileId)
          .execute();
        const editionId = await new BookRepository(f.db).addEdition(f.workId, {
          kind: "ebook",
          isbn: "9780306406157",
        });
        await new BookMonitoringService(f.db).setEdition(f.workId, "epub", {
          targetId: f.target.id,
          expectedEditionId: null,
          editionId,
        });
        const resourceRef = `book-edition:${editionId}`;
        const evaluated = await f.preview("epub", resourceRef);
        expect(evaluated.candidates[0]?.accepted).toBe(true);
        await f.db
          .updateTable("book_editions")
          .set({ isbn: "9780765326355" })
          .where("id", "=", editionId)
          .execute();
        const before = await f.db.selectFrom("grabs").selectAll().execute();
        const result = await f.select(
          evaluated.attemptId,
          evaluated.candidates[0]!.groupKey,
          "epub",
          resourceRef
        );
        expect(result.statusCode, result.body).toBe(409);
        expect(await f.db.selectFrom("grabs").selectAll().execute()).toEqual(before);
        expect(f.client.additions).toEqual([]);
      } finally {
        await f.close();
      }
    });

    it("rechecks a selected profile after minting a capability and before client dispatch", async () => {
      const f = await fixture();
      try {
        await f.db
          .updateTable("quality_profiles")
          .set({ min_format_score: 0 })
          .where("id", "=", f.strictProfileId)
          .execute();
        const evaluated = await f.preview();
        expect(evaluated.candidates[0]).toMatchObject({ accepted: true });

        const broker = f.runtime.effectBroker;
        const authorize = broker.authorize.bind(broker);
        let driftedAfterGrant = false;
        broker.authorize = async (effectClass, op) => {
          const grant = await authorize(effectClass, op);
          if (
            !driftedAfterGrant &&
            effectClass === "ACQUISITION" &&
            op === "download.add" &&
            grant.granted
          ) {
            driftedAfterGrant = true;
            await f.db
              .updateTable("quality_profiles")
              .set({ min_format_score: 1 })
              .where("id", "=", f.strictProfileId)
              .execute();
          }
          return grant;
        };

        const selected = await f.select(evaluated.attemptId, evaluated.candidates[0]!.groupKey);
        expect(driftedAfterGrant).toBe(true);
        expect(selected.statusCode, selected.body).toBe(409);
        expect(f.client.additions).toEqual([]);
        expect(await f.db.selectFrom("grabs").select("status").execute()).toEqual([
          { status: "abandoned" },
        ]);
      } finally {
        await f.close();
      }
    });
  });
}
