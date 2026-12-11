import { linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { ClientJob, DownloadClientAdapter } from "@mediarr/download-clients";
import { OwnershipGraph } from "@mediarr/storage";
import { syncClientOwnership } from "./services/clientOwnershipSync.js";

/** Master TODO 127 — torrent clients are read into the ownership graph; cross-seeds are detected. */
let ctx: TestDbContext;
let tmp: string;
const clientIds = { a: randomUUID(), b: randomUUID() };

const job = (externalId: string, savePath: string): ClientJob => ({
  externalId,
  name: `Torrent ${externalId}`,
  state: "seeding" as ClientJob["state"],
  progress: 1,
  sizeBytes: 5,
  uploadedBytes: 0,
  ratio: 1,
  seedingTimeSeconds: 100,
  etaSeconds: null,
  category: "movies",
  savePath,
  contentPath: null,
  seeding: true,
  errorMessage: null,
});

async function addClient(id: string, name: string) {
  const now = nowIso();
  await ctx.handle.db
    .insertInto("download_clients")
    .values({
      id,
      name,
      kind: "fixture",
      enabled: 1,
      priority: 1,
      host: "fixture.invalid",
      port: 1,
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
}

beforeAll(async () => {
  ctx = await createSqliteTestDb();
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-xseed-"));
  mkdirSync(path.join(tmp, "a"));
  mkdirSync(path.join(tmp, "b"));
  writeFileSync(path.join(tmp, "a", "film.mkv"), "bytes");
  // the second client seeds the same bytes under another name: a cross-seed
  linkSync(path.join(tmp, "a", "film.mkv"), path.join(tmp, "b", "film.mkv"));
  await addClient(clientIds.a, "Client A");
  await addClient(clientIds.b, "Client B");
});
afterAll(async () => {
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const adapter = (jobs: Record<string, ClientJob[]>, failFiles = false): DownloadClientAdapter =>
  ({
    getJobs: async (config: { id: string }) => jobs[config.id] ?? [],
    getJobsSnapshot: async (config: { id: string }) => ({
      jobs: jobs[config.id] ?? [],
      complete: true,
      authenticated: true,
      observedAt: new Date().toISOString(),
    }),
    getFiles: async () => {
      if (failFiles) throw new Error("listing failed");
      return [{ index: 0, path: "film.mkv", sizeBytes: 5, progress: 1, priority: "normal" }];
    },
  }) as unknown as DownloadClientAdapter;

describe("syncClientOwnership", () => {
  it("ingests the tail beyond 500 while an unproven inventory remains additive only", async () => {
    const clientId = randomUUID();
    await addClient(clientId, "Large client");
    const jobs = Array.from({ length: 601 }, (_, index) => job(`large-${index}`, "/downloads/a"));
    const ingestTorrent = vi.fn(async (torrent: { hash: string }) => ({ torrentId: torrent.hash, missing: false })),
      deactivateOwner = vi.fn(async () => {});
    const source = adapter({ [clientId]: jobs });
    const deps = {
      db: ctx.handle.db,
      ownership: { ingestTorrent, deactivateOwner },
      adapterFor: () => source,
      configFor: (client: { id: string }) => ({ id: client.id }) as never,
      mapPath: async () => path.join(tmp, "a", "film.mkv"),
    };
    let result = await syncClientOwnership(deps);
    expect(result.find((row) => row.clientId === clientId)).toMatchObject({
      torrents: 601,
      complete: true,
      deactivated: 0,
    });
    expect(ingestTorrent.mock.calls.some(([torrent]) => torrent.hash === "large-600")).toBe(true);
    const proof = source.getJobsSnapshot!;
    let targetReads = 0;
    source.getJobsSnapshot = async (config) => {
      const snapshot = await proof(config);
      return config.id === clientId && ++targetReads === 2
        ? { ...snapshot, jobs: snapshot.jobs.slice(0, -1) }
        : snapshot;
    };
    result = await syncClientOwnership(deps);
    expect(result.find((row) => row.clientId === clientId)).toMatchObject({
      torrents: 601,
      complete: false,
      deactivated: 0,
    });
    delete source.getJobsSnapshot;
    ingestTorrent.mockClear();
    result = await syncClientOwnership(deps);
    expect(result.find((row) => row.clientId === clientId)).toMatchObject({
      torrents: 601,
      complete: false,
      deactivated: 0,
    });
    expect(deactivateOwner).not.toHaveBeenCalled();
    await ctx.handle.db.deleteFrom("download_clients").where("id", "=", clientId).execute();
  });

  it("ingests both clients and classifies the shared inode as cross-seeded", async () => {
    const graph = new OwnershipGraph(ctx.handle.db);
    const summary = await syncClientOwnership({
      db: ctx.handle.db,
      ownership: graph,
      adapterFor: () =>
        adapter({
          [clientIds.a]: [job("hash-a", "/downloads/a")],
          [clientIds.b]: [job("hash-b", "/downloads/b")],
        }),
      configFor: (client) => ({ id: client.id }) as never,
      // the client's /downloads is Mediarr's tmp folder
      mapPath: async (_client, reported) =>
        reported.startsWith("/downloads/")
          ? path.join(tmp, reported.slice("/downloads/".length))
          : null,
    });
    expect(summary.map((entry) => [entry.torrents, entry.complete])).toEqual([
      [1, true],
      [1, true],
    ]);
    const owners = await graph.ownersOfPath(path.join(tmp, "a", "film.mkv"));
    expect(owners?.classification).toBe("cross-seeded");
  });

  it("never deactivates torrents on an incomplete pass", async () => {
    const graph = new OwnershipGraph(ctx.handle.db);
    const summary = await syncClientOwnership({
      db: ctx.handle.db,
      ownership: graph,
      adapterFor: () =>
        adapter(
          {
            [clientIds.a]: [job("hash-a", "/downloads/a")],
            [clientIds.b]: [job("hash-b", "/downloads/b")],
          },
          true
        ),
      configFor: (client) => ({ id: client.id }) as never,
      mapPath: async () => null,
    });
    expect(
      summary.every((entry) => (entry.deactivated === 0 && !entry.complete) || entry.torrents === 0)
    ).toBe(true);
    const torrents = await ctx.handle.db
      .selectFrom("owned_torrents")
      .select(["id", "missing"])
      .execute();
    expect(torrents.filter((t) => Number(t.missing) === 1)).toEqual([]);
  });
});

describe("unregistered torrents (TODO 128)", () => {
  it("records the tracker's unregistered verdict for the ownership findings", async () => {
    const graph = new OwnershipGraph(ctx.handle.db);
    const base = adapter({ [clientIds.a]: [job("hash-gone", "/downloads/a")], [clientIds.b]: [] });
    await syncClientOwnership({
      db: ctx.handle.db,
      ownership: graph,
      adapterFor: () =>
        ({
          ...base,
          getJobs: base.getJobs,
          getFiles: base.getFiles,
          getTrackers: async () => [
            {
              url: "https://tracker.example/announce",
              status: "Unregistered torrent",
              tier: 0,
              peers: 0,
            },
          ],
        }) as unknown as DownloadClientAdapter,
      configFor: (client) => ({ id: client.id }) as never,
      mapPath: async (_client, reported) =>
        reported.startsWith("/downloads/")
          ? path.join(tmp, reported.slice("/downloads/".length))
          : null,
    });
    const row = await ctx.handle.db
      .selectFrom("owned_torrents")
      .select(["state", "tracker"])
      .where("id", "=", `${clientIds.a}:hash-gone`)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ state: "unregistered", tracker: "Unregistered torrent" });
  });
});

describe("claim deactivation needs strong evidence", () => {
  it("removes a vanished torrent only after two complete passes, never on an empty listing", async () => {
    const clientC = randomUUID();
    await addClient(clientC, "Client C");
    writeFileSync(path.join(tmp, "a", "other.mkv"), "other");
    const graph = new OwnershipGraph(ctx.handle.db);
    const files = (name: string) => [
      { index: 0, path: name, sizeBytes: 5, progress: 1, priority: "normal" },
    ];
    const run = (jobs: ClientJob[]) =>
      syncClientOwnership({
        db: ctx.handle.db,
        ownership: graph,
        adapterFor: (kind) =>
          kind === "fixture"
            ? ({
                getJobs: async (config: { id: string }) => (config.id === clientC ? jobs : []),
                getJobsSnapshot: async (config: { id: string }) => ({
                  jobs: config.id === clientC ? jobs : [],
                  complete: true,
                  authenticated: true,
                  observedAt: new Date().toISOString(),
                }),
                // aria2-style absolute file paths
                getFiles: async (_config: unknown, id: string) =>
                  files(id === "keep" ? "/downloads/a/film.mkv" : "/downloads/a/other.mkv"),
              } as unknown as DownloadClientAdapter)
            : null,
        configFor: (client) => ({ id: client.id }) as never,
        mapPath: async (_client, reported) =>
          reported.startsWith("/downloads/")
            ? path.join(tmp, reported.slice("/downloads/".length))
            : null,
      });
    const state = async (hash: string) =>
      (
        await ctx.handle.db
          .selectFrom("owned_torrents")
          .select("state")
          .where("id", "=", `${clientC}:${hash}`)
          .executeTakeFirstOrThrow()
      ).state;
    const activeClaims = async (hash: string) =>
      (
        await ctx.handle.db
          .selectFrom("ownership_claims")
          .select("id")
          .where("owner_ref", "=", `${clientC}:${hash}`)
          .where("active", "=", 1)
          .execute()
      ).length;

    await run([job("keep", "/downloads/a"), job("gone", "/downloads/a")]);
    expect(await activeClaims("keep")).toBe(1);
    expect(await activeClaims("gone")).toBe(1);
    // an empty listing (client still loading) changes nothing
    await run([]);
    expect(await state("gone")).not.toBe("absent");
    // first absence: only noted
    await run([job("keep", "/downloads/a")]);
    expect(await state("gone")).toBe("absent");
    expect(await activeClaims("gone")).toBe(1);
    // second consecutive absence: the claim goes
    await run([job("keep", "/downloads/a")]);
    expect(await state("gone")).toBe("removed");
    expect(await activeClaims("gone")).toBe(0);
    expect(await activeClaims("keep")).toBe(1);
  });
});

it("preserves missing-file evidence when a later torrent listing is only partly mapped", async () => {
  const clientId = randomUUID();
  await addClient(clientId, "Incomplete mapping fixture");
  const graph = new OwnershipGraph(ctx.handle.db);
  let partial = false;
  const run = () =>
    syncClientOwnership({
      db: ctx.handle.db,
      ownership: graph,
      adapterFor: () =>
        ({
          getJobs: async (config: { id: string }) =>
            config.id === clientId ? [job("partial", "/downloads/a")] : [],
          getFiles: async () =>
            ["film.mkv", "absent.mkv"].map((name, index) => ({
              index,
              path: name,
              sizeBytes: 5,
              progress: 1,
              priority: "normal",
            })),
        }) as unknown as DownloadClientAdapter,
      configFor: (client) => ({ id: client.id }) as never,
      mapPath: async (_client, reported) =>
        partial && reported.endsWith("absent.mkv")
          ? null
          : path.join(tmp, reported.slice("/downloads/".length)),
    });
  await run();
  const torrentId = `${clientId}:partial`;
  const row = () =>
    ctx.handle.db
      .selectFrom("owned_torrents")
      .select(["missing"])
      .where("id", "=", torrentId)
      .executeTakeFirstOrThrow();
  const content = () =>
    ctx.handle.db
      .selectFrom("torrent_content")
      .selectAll()
      .where("torrent_id", "=", torrentId)
      .orderBy("id")
      .execute();
  expect(Number((await row()).missing)).toBe(1);
  const before = await content();
  partial = true;
  expect((await run()).find((item) => item.clientId === clientId)?.complete).toBe(false);
  expect(Number((await row()).missing)).toBe(1);
  expect(await content()).toEqual(before);
});
