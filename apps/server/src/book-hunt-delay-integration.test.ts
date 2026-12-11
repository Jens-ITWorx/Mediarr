import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso, type IndexersTable } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { BookMonitoringService, bookResourceRef } from "@mediarr/books";
import { AcquisitionOrchestrator } from "@mediarr/acquisition";
import {
  AdapterRegistry,
  ClientRouter,
  capabilityTable,
  type ClientJob,
  type DownloadClientAdapter,
} from "@mediarr/download-clients";
import { SearchPlanner, type IndexerClient, type RawRelease } from "@mediarr/indexers";
import { EventLog } from "@mediarr/jobs";
import { RecycleBin } from "@mediarr/storage";
import { testRecycler } from "@mediarr/storage/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import { ensureDefaultPolicies, loadDefaultPolicy, loadPolicyById } from "./services/policy.js";
import { resumeAcquisitionDelays } from "./services/acquisition-delays.js";

const PAST = "2020-01-01T00:00:00.000Z";
const BOOK_TITLE = "Pinned Hunt Book";
const BOOK_AUTHOR = "Pinned Hunt Author";

class FixtureDownloadClient implements DownloadClientAdapter {
  readonly kind = "book-hunt-delay-fixture";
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

function release(
  title: string,
  publishDate = new Date(Date.now() - 5 * 60_000).toISOString()
): RawRelease {
  return {
    indexerId: "book-hunt-indexer",
    indexerName: "Synthetic Book Indexer",
    title,
    guid: randomUUID(),
    downloadUrl: `https://synthetic.invalid/${encodeURIComponent(title)}.torrent`,
    magnetUrl: null,
    infohash: randomUUID().replaceAll("-", "").padEnd(40, "0"),
    sizeBytes: 8 * 1024 ** 2,
    publishDate,
    seeders: 40,
    leechers: 1,
    categories: [7000, 7020],
    flags: [],
    protocol: "torrent",
  };
}

for (const dialect of await testDialects()) {
  describe(`Book Hunt delayed acquisition integration [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let client: FixtureDownloadClient;
    let releases: RawRelease[];
    let searches: number;
    let acquisitionCapabilityCalls: number;
    let denyAcquisitionCapability: boolean;

    const fixture = () => {
      const db = ctx.handle.db;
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
          searches++;
          return releases;
        },
      };
      const adapters = new AdapterRegistry();
      adapters.register(client);
      return new AcquisitionOrchestrator({
        db,
        loadCurrentBookPolicy: (profileId) => loadPolicyById(db, profileId),
        planner: new SearchPlanner(db, () => scriptedIndexer),
        clientRouter: new ClientRouter(db, adapters),
        events: new EventLog(db),
        acquisitionCapability: async () => {
          acquisitionCapabilityCalls++;
          return denyAcquisitionCapability
            ? null
            : mintTestCapability("ACQUISITION", "book-hunt-delay.dispatch", "normal");
        },
        filesystemWriteCapability: async () => {
          throw new Error("Filesystem writes are outside this acquisition-delay test");
        },
        resolveDownloadOutputPath: async () => {
          throw new Error("Import is outside this acquisition-delay test");
        },
        libraryRoots: { movie: "/unused/movies", series: "/unused/series", book: "/unused/books" },
        importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
        recycleBin: testRecycler(new RecycleBin(db, "/unused/recycle")),
      });
    };

    async function seedPinnedTarget() {
      const db = ctx.handle.db;
      const books = new BookRepository(db);
      const monitoring = new BookMonitoringService(db);
      const authorId = await books.createAuthor({ name: BOOK_AUTHOR });
      const workId = await books.addWork(authorId, {
        title: BOOK_TITLE,
        firstPublishedYear: 2015,
      });
      const pinnedEditionId = await books.addEdition(workId, { kind: "ebook" });
      const siblingEditionId = await books.addEdition(workId, {
        kind: "ebook",
        editionName: "Sibling ebook edition",
      });
      await monitoring.setTargets(workId, [{ format: "epub", editionId: pinnedEditionId }]);
      const target = (await monitoring.targetsFor(workId))[0]!;
      return {
        authorId,
        workId,
        pinnedEditionId,
        siblingEditionId,
        target,
        resourceRef: bookResourceRef(workId, pinnedEditionId),
        monitoring,
      };
    }

    async function deferPinnedTarget() {
      const db = ctx.handle.db;
      const pinned = await seedPinnedTarget();
      await db.updateTable("delay_profiles").set({ torrent_delay_minutes: 60 }).execute();
      const policy = await loadDefaultPolicy(db);
      releases = [release(`${BOOK_AUTHOR} - ${BOOK_TITLE} (2015) (epub) - INITIAL`)];

      const result = await fixture().acquireItem(pinned.resourceRef, policy, {
        trigger: "campaign",
        representationSlot: "epub",
        bookTargetId: pinned.target.id,
      });

      expect(result.perSlot[0]?.result.grabbed).toBe(false);
      expect(result.perSlot[0]?.result.pendingUntil).toBeTruthy();
      expect(client.additions).toEqual([]);
      const delay = await db.selectFrom("acquisition_delays").selectAll().executeTakeFirstOrThrow();
      expect(delay).toMatchObject({
        state: "pending",
        resource_ref: pinned.resourceRef,
        book_target_id: pinned.target.id,
        representation_tag: "epub",
        slot_key: "epub",
      });
      return { ...pinned, delayId: delay.id };
    }

    beforeEach(async () => {
      ctx = await dialect.create();
      const db = ctx.handle.db;
      await ensureDefaultPolicies(db);
      client = new FixtureDownloadClient();
      releases = [];
      searches = 0;
      acquisitionCapabilityCalls = 0;
      denyAcquisitionCapability = false;

      const indexer: IndexersTable = {
        id: "book-hunt-indexer",
        name: "Synthetic Book Indexer",
        protocol: "torznab",
        enabled: 1,
        priority: 0,
        url: "https://synthetic.invalid/api",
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
        created_at: nowIso(),
        updated_at: nowIso(),
      };
      await db.insertInto("indexers").values(indexer).execute();
      await db
        .insertInto("download_clients")
        .values({
          id: "book-hunt-client",
          name: "Synthetic Book Download Client",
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
    });

    afterEach(async () => ctx.cleanup());

    it("defers an exact pinned EPUB target, then fresh-resumes once under the current delay policy", async () => {
      const pending = await deferPinnedTarget();
      const db = ctx.handle.db;
      const beforeResumeSearches = searches;
      await db.updateTable("delay_profiles").set({ torrent_delay_minutes: 0 }).execute();
      await db
        .updateTable("acquisition_delays")
        .set({ next_at: PAST })
        .where("id", "=", pending.delayId)
        .execute();
      const freshTitle = `${BOOK_AUTHOR} - ${BOOK_TITLE} (2015) (epub) - FRESH`;
      releases = [release(freshTitle, PAST)];

      await resumeAcquisitionDelays(db, fixture(), async () => true);

      expect(searches).toBeGreaterThan(beforeResumeSearches);
      expect(client.additions).toEqual([freshTitle]);
      const grab = await db.selectFrom("grabs").selectAll().executeTakeFirstOrThrow();
      expect(grab).toMatchObject({
        resource_ref: pending.resourceRef,
        representation_slot: "epub",
        representation_slot_key: "epub",
      });
      const delay = await db
        .selectFrom("acquisition_delays")
        .selectAll()
        .where("id", "=", pending.delayId)
        .executeTakeFirstOrThrow();
      expect(delay).toMatchObject({
        state: "completed",
        book_target_id: pending.target.id,
        resource_ref: `book-edition:${pending.pinnedEditionId}`,
        representation_tag: "epub",
        slot_key: "epub",
      });

      await resumeAcquisitionDelays(db, fixture(), async () => true);
      expect(client.additions).toHaveLength(1);
    });

    it("fresh resume applies the currently assigned Book policy", async () => {
      const pending = await deferPinnedTarget();
      const db = ctx.handle.db;
      const base = await db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
      await db
        .insertInto("quality_profiles")
        .values({ ...base, id: "strict-book-profile", name: "Strict Book", min_format_score: 1 })
        .execute();
      await db
        .updateTable("book_format_targets")
        .set({ quality_profile_id: "strict-book-profile" })
        .where("id", "=", pending.target.id)
        .execute();
      await db.updateTable("delay_profiles").set({ torrent_delay_minutes: 0 }).execute();
      await db
        .updateTable("acquisition_delays")
        .set({ next_at: PAST })
        .where("id", "=", pending.delayId)
        .execute();
      const before = searches;
      await resumeAcquisitionDelays(db, fixture(), async () => true);
      expect(searches).toBeGreaterThan(before);
      expect(client.additions).toEqual([]);
      const snapshots = await db.selectFrom("decision_snapshots").selectAll().execute();
      expect(snapshots).toHaveLength(2);
    });

    it("cancels the old intent when an identical-format target is replaced with a sibling Edition pin", async () => {
      const pending = await deferPinnedTarget();
      const replacement = await pending.monitoring.setTargets(pending.workId, [
        { format: "epub", editionId: pending.siblingEditionId },
      ]);
      expect(replacement[0]?.id).not.toBe(pending.target.id);
      const db = ctx.handle.db;
      await db
        .updateTable("acquisition_delays")
        .set({ next_at: PAST })
        .where("id", "=", pending.delayId)
        .execute();

      await resumeAcquisitionDelays(db, fixture(), async () => true);

      expect(client.additions).toEqual([]);
      expect(searches).toBe(1); // only the original campaign search; stale pinned target is refused first
      expect(
        (
          await db
            .selectFrom("acquisition_delays")
            .select("state")
            .where("id", "=", pending.delayId)
            .executeTakeFirstOrThrow()
        ).state
      ).toBe("cancelled");
    });

    it.each(["author", "work"] as const)(
      "cancels when the %s parent is unmonitored",
      async (parent) => {
        const pending = await deferPinnedTarget();
        const db = ctx.handle.db;
        if (parent === "author") {
          await db
            .updateTable("authors")
            .set({ monitored: 0 })
            .where("identity_id", "=", pending.authorId)
            .execute();
        } else {
          await db
            .updateTable("works")
            .set({ monitored: 0 })
            .where("identity_id", "=", pending.workId)
            .execute();
        }
        await db
          .updateTable("acquisition_delays")
          .set({ next_at: PAST })
          .where("id", "=", pending.delayId)
          .execute();

        await resumeAcquisitionDelays(db, fixture(), async () => true);

        expect(client.additions).toEqual([]);
        expect(searches).toBe(1);
        expect(
          (
            await db
              .selectFrom("acquisition_delays")
              .select("state")
              .where("id", "=", pending.delayId)
              .executeTakeFirstOrThrow()
          ).state
        ).toBe("cancelled");
      }
    );

    it("cancels a wanted snapshot when a live asset for its pinned EPUB appears before resume", async () => {
      const pending = await deferPinnedTarget();
      const db = ctx.handle.db;
      const assetId = randomUUID();
      await db
        .insertInto("file_assets")
        .values({
          id: assetId,
          path: "/synthetic/library/pinned-book.epub",
          size_bytes: 1024,
          mtime: null,
          media_info: null,
          discovered_at: nowIso(),
          verified_at: null,
          missing_since: null,
          created_at: nowIso(),
          updated_at: nowIso(),
          device_id: null,
          inode: null,
          link_count: null,
          quick_hash: null,
          import_quality: null,
          import_revision: null,
          post_processing_until: null,
        })
        .execute();
      await new BookRepository(db).attachFormatAsset(pending.pinnedEditionId, assetId, "epub");
      // Deliberately do not recompute cached target.state: resume must inspect live format evidence.
      expect((await pending.monitoring.targetsFor(pending.workId))[0]?.state).toBe("wanted");
      await db
        .updateTable("acquisition_delays")
        .set({ next_at: PAST })
        .where("id", "=", pending.delayId)
        .execute();

      await resumeAcquisitionDelays(db, fixture(), async () => true);

      expect(client.additions).toEqual([]);
      expect(searches).toBe(1);
      expect(
        (
          await db
            .selectFrom("acquisition_delays")
            .select("state")
            .where("id", "=", pending.delayId)
            .executeTakeFirstOrThrow()
        ).state
      ).toBe("cancelled");
    });

    it("checks the final acquisition capability and never adds externally when Observe denies it", async () => {
      const pending = await deferPinnedTarget();
      const db = ctx.handle.db;
      await db.updateTable("delay_profiles").set({ torrent_delay_minutes: 0 }).execute();
      await db
        .updateTable("acquisition_delays")
        .set({ next_at: PAST })
        .where("id", "=", pending.delayId)
        .execute();
      releases = [release(`${BOOK_AUTHOR} - ${BOOK_TITLE} (2015) (epub) - FRESH`, PAST)];
      denyAcquisitionCapability = true;

      await resumeAcquisitionDelays(db, fixture(), async () => true);

      expect(acquisitionCapabilityCalls).toBe(1);
      expect(client.additions).toEqual([]);
      const grab = await db.selectFrom("grabs").selectAll().executeTakeFirstOrThrow();
      expect(grab).toMatchObject({
        resource_ref: pending.resourceRef,
        representation_slot: "epub",
        representation_slot_key: "epub",
        // A3: never dispatched → abandoned (inactive, never blocklisted), not a pending intent the
        // poller would later fail as intent_unconfirmed
        status: "abandoned",
        failure_reason: "dispatch_suppressed_by_mode",
      });
      // nothing was grabbed, so the delay stays pending for a later, permitted attempt
      expect(
        (
          await db
            .selectFrom("acquisition_delays")
            .select("state")
            .where("id", "=", pending.delayId)
            .executeTakeFirstOrThrow()
        ).state
      ).toBe("pending");
    });
  });
}
