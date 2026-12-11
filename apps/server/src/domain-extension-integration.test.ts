import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { nowIso, type IndexersTable } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { DomainBehaviorRegistry, getDomain, UnsupportedDomainBehavior } from "@mediarr/domain";
import { EventLog, JobEngine } from "@mediarr/jobs";
import { MonitorEngine, type MonitorProvider } from "@mediarr/monitoring";
import { SearchPlanner, type IndexerClient } from "@mediarr/indexers";
import { DecisionEngine } from "@mediarr/release-engine";
import type { AcquisitionTargetPorts } from "@mediarr/acquisition";
import {
  createMonitorAcquisitionDispatcher,
  type MonitorDomainPorts,
} from "./services/monitorDomainHandlers.js";
import { MutationGuard, RuntimeModeService } from "./services/operations.js";
import { ensureDefaultPolicies, loadDefaultPolicy } from "./services/policy.js";

/** A new source-backed, preview-only domain. It owns no invented generic media aggregate. */
describe.each(await testDialects())(
  "statically registered fixture domain [$name]",
  ({ create }) => {
    it("uses durable monitor/job/search/decision infrastructure across restart and refuses unsupported effects", async () => {
      const context = await create();
      const db = context.handle.db;
      let worker: JobEngine | undefined;
      try {
        const events = new EventLog(db);
        const tablesBefore = (await db.introspection.getTables()).map((table) => table.name).sort();
        await ensureDefaultPolicies(db);
        const modes = new RuntimeModeService(db);
        await modes.setObserve(true);
        const guard = new MutationGuard(modes, async () => (await modes.observeStatus()).observe);
        const indexer: IndexersTable = {
          id: randomUUID(),
          name: "Fixture catalog",
          protocol: "torznab",
          enabled: 1,
          priority: 0,
          url: "https://fixture.invalid/api",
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
        // Only the external provider is scripted. Search planning, deduplication, policy evaluation,
        // persistence, execution generations and restart recovery are the production implementations.
        const client: IndexerClient = {
          async fetchCapabilities() {
            const unavailable = { available: false, params: [] };
            return {
              search: { available: true, params: ["q"] },
              tvSearch: unavailable,
              movieSearch: unavailable,
              musicSearch: unavailable,
              bookSearch: unavailable,
              categories: [],
            };
          },
          async search() {
            return [
              {
                indexerId: indexer.id,
                indexerName: indexer.name,
                protocol: "torrent",
                title: "Fixture bulletin",
                guid: "fixture-bulletin-1",
                downloadUrl: null,
                magnetUrl: "magnet:?xt=urn:btih:" + "a".repeat(40),
                infohash: "a".repeat(40),
                sizeBytes: 1024,
                publishDate: nowIso(),
                seeders: 10,
                leechers: 0,
                categories: [],
                flags: [],
              },
            ];
          },
        };
        const planner = new SearchPlanner(db, () => client);
        const provider: MonitorProvider = {
          key: "fixture-bulletin-provider",
          kinds: ["fixture-bulletin"],
          async discover(request) {
            return {
              items: request.cursor?.lastExternalId
                ? []
                : [{ externalId: "one", title: "Fixture bulletin", publishedAt: nowIso() }],
              cursor: { lastExternalId: "one" },
            };
          },
        };
        type Ports = MonitorDomainPorts & AcquisitionTargetPorts;
        const registry = new DomainBehaviorRegistry<Ports>();
        let jobQueue = new JobEngine(db, { pollMs: 20, maxConcurrent: 1 });
        registry.register({
          declaration: {
            ...getDomain("periodical"),
            key: "extension:fixture-bulletin",
            label: "Fixture bulletins",
            editions: false,
            qualityDimensions: "none",
            defaultIndexerCategory: "",
          },
          resourceKinds: ["fixture-bulletin"],
          sourceKinds: provider.kinds,
          cursorNamespaces: ["z:"],
          ports: {
            privateEvents: false,
            resolve: async ({ resourceRef }) => ({
              intent: { domain: "other", granularity: "item", title: "Fixture bulletin" },
              target: { domain: "other", resourceRef, title: "Fixture bulletin" },
              matcher: {
                nonVideo: true,
                matchIdentity: (_parsed, title) => ({ ok: title === "Fixture bulletin" }),
              },
            }),
            acquire: async ({ discoveredItemId }) => {
              await jobQueue.enqueue(
                "fixture.preview",
                { resourceRef: `fixture-bulletin:${discoveredItemId}` },
                {
                  resourceRef: `fixture-bulletin:${discoveredItemId}`,
                  idempotencyKey: `fixture-preview:${discoveredItemId}`,
                }
              );
              return { acquired: true };
            },
          },
        });
        const makeMonitor = () => {
          const monitor = new MonitorEngine(db, {
            onAcquire: createMonitorAcquisitionDispatcher(
              {
                db,
                events,
                engine: jobQueue,
                authorize: () => guard.authorize("monitor.acquire", "acquire"),
              },
              registry
            ),
          });
          monitor.register(provider);
          return monitor;
        };
        const monitor = makeMonitor();
        const sourceId = await monitor.createSource({
          kind: "fixture-bulletin",
          provider: provider.key,
          locator: "fixture://bulletins",
          label: "Fixture source",
          mode: "auto_future",
        });
        await monitor.tick();
        const discovery = await db
          .selectFrom("discovered_items")
          .selectAll()
          .where("source_id", "=", sourceId)
          .executeTakeFirstOrThrow();
        expect(discovery.state).toBe("accepted");
        expect(
          await db.selectFrom("jobs").select("id").where("type", "=", "fixture.preview").execute()
        ).toHaveLength(0);
        expect(
          await db
            .selectFrom("monitor_acquisitions")
            .select("status")
            .where("discovered_item_id", "=", discovery.id)
            .executeTakeFirst()
        ).toMatchObject({ status: "pending" });

        await modes.setObserve(false);
        // Reconstruct services over the same durable state; no source/schema changes on registration.
        jobQueue = new JobEngine(db, { pollMs: 20, maxConcurrent: 1 });
        const restartedMonitor = makeMonitor();
        expect((await restartedMonitor.acceptItem(discovery.id)).acquired).toBe(true);
        expect((await restartedMonitor.acceptItem(discovery.id)).acquired).toBe(false);
        const queued = await db
          .selectFrom("jobs")
          .selectAll()
          .where("type", "=", "fixture.preview")
          .execute();
        expect(queued).toHaveLength(1);
        worker = new JobEngine(db, { pollMs: 20, maxConcurrent: 1 });
        worker.registerHandler("fixture.preview", async (execution) => {
          await execution.assertActive?.();
          const permission = await guard.authorize("fixture.preview", "acquire");
          if (!permission.allowed) throw new Error(permission.reason);
          const resourceRef = queued[0]!.resource_ref!;
          const registration = registry.forResource(resourceRef);
          const resolved = await registry.requirePort(registration, "resolve")({ resourceRef });
          if (!resolved) throw new Error("fixture target disappeared");
          const searched = await planner.search(resolved.intent, [indexer], {
            resourceRef,
            correlationId: execution.correlationId,
            signal: execution.signal,
          });
          await execution.assertActive?.();
          const decision = await new DecisionEngine(db).decide(
            searched.groups,
            resolved.target,
            await loadDefaultPolicy(db),
            {
              searchAttemptId: searched.attemptId,
              correlationId: execution.correlationId,
              ...(resolved.matcher ? { matcher: resolved.matcher } : {}),
            }
          );
          await events.append("fixture.previewed", {
            resourceRef,
            jobId: execution.jobId,
            correlationId: execution.correlationId,
            payload: { snapshotId: decision.snapshotId },
          });
          return { snapshotId: decision.snapshotId };
        });
        await worker.start();
        await vi.waitFor(
          async () => expect((await worker!.get(queued[0]!.id))?.status).toBe("succeeded"),
          { timeout: 10_000 }
        );
        await worker.stop();
        expect(
          await db
            .selectFrom("search_attempts")
            .select("id")
            .where("resource_ref", "=", queued[0]!.resource_ref)
            .execute()
        ).toHaveLength(1);
        expect(
          await db
            .selectFrom("decision_snapshots")
            .select("id")
            .where("resource_ref", "=", queued[0]!.resource_ref)
            .execute()
        ).toHaveLength(1);
        expect(
          await db
            .selectFrom("events")
            .select("id")
            .where("type", "=", "fixture.previewed")
            .execute()
        ).toHaveLength(1);
        expect(() =>
          registry.requirePort(registry.forResource(queued[0]!.resource_ref!), "materialize")
        ).toThrow(UnsupportedDomainBehavior);
        expect(await db.selectFrom("file_operations").select("id").execute()).toHaveLength(0);
        expect(await db.selectFrom("grabs").select("id").execute()).toHaveLength(0);
        expect((await db.introspection.getTables()).map((table) => table.name).sort()).toEqual(
          tablesBefore
        );
      } finally {
        await worker?.stop();
        await context.cleanup();
      }
    });
  }
);
