import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { AdultRepository } from "@mediarr/adult";
import { AcquisitionOrchestrator } from "@mediarr/acquisition";
import { AdapterRegistry, ClientRouter } from "@mediarr/download-clients";
import { SearchPlanner } from "@mediarr/indexers";
import { EventLog } from "@mediarr/jobs";
import { RecycleBin } from "@mediarr/storage";
import { testRecycler } from "@mediarr/storage/testing";
import { parseRelease } from "@mediarr/release-engine";

/** Master TODO 258 — adult targets resolve only while the domain is enabled. */
let ctx: TestDbContext;
let orchestrator: AcquisitionOrchestrator;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  orchestrator = new AcquisitionOrchestrator({
    db,
    planner: new SearchPlanner(db, () => {
      throw Error("no search expected");
    }),
    clientRouter: new ClientRouter(db, new AdapterRegistry()),
    events: new EventLog(db),
    acquisitionCapability: async () => {
      throw Error("no dispatch expected");
    },
    filesystemWriteCapability: async () => {
      throw Error("no import expected");
    },
    resolveDownloadOutputPath: async () => {
      throw Error("no import expected");
    },
    libraryRoots: { movie: "/unused/movie", series: "/unused/series", adult: "/unused/adult" },
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
    recycleBin: testRecycler(new RecycleBin(db, "/unused/recycle")),
  });
});
afterEach(async () => {
  await ctx.cleanup();
});

const enable = (value: "1" | "0") =>
  ctx.handle.db
    .insertInto("app_settings")
    .values({ key: "adult.enabled", value, updated_at: nowIso() })
    .onConflict((c) => c.column("key").doUpdateSet({ value }))
    .execute();

describe("adult acquisition targets", () => {
  it("resolves a scene with the XXX category and a studio/date matcher, only while enabled", async () => {
    const repo = new AdultRepository(ctx.handle.db);
    const network = await repo.createStudio({ name: "Canary Network" });
    const studio = await repo.createStudio({ name: "Canary Studio", parentIdentityId: network });
    const performer = await repo.createPerformer({ name: "Jane Doe" });
    const scene = await repo.createItem({
      kind: "scene",
      title: "Pool Party",
      studioIdentityId: studio,
      releaseDate: "2024-01-15",
      performers: [{ identityId: performer }],
    });
    const ref = `adult-scene:${scene}`;
    expect(await orchestrator.resolveTarget(ref)).toBeNull();
    await enable("1");
    const resolved = await orchestrator.resolveTarget(ref);
    expect(resolved?.intent).toMatchObject({
      domain: "adult",
      granularity: "item",
      title: "Canary Studio 24 01 15",
      categories: [6000],
    });
    expect(resolved?.target).toMatchObject({ resourceRef: ref, domain: "adult", airDate: "2024-01-15" });
    const accept = (title: string) =>
      resolved!.matcher!.matchIdentity(parseRelease(title), title, resolved!.target).ok;
    expect(accept("CanaryStudio.24.01.15.Jane.Doe.Pool.Party.XXX.1080p.MP4-GRP")).toBe(true);
    expect(accept("CanaryNetwork.24.01.15.Jane.Doe.XXX.1080p.MP4-GRP")).toBe(true);
    expect(accept("OtherStudio.24.01.15.Jane.Doe.XXX.1080p.MP4-GRP")).toBe(false);
    // the matcher's quality reading makes a bare-resolution release decidable
    const qualityOf = (resolved!.matcher as unknown as { qualityOf: (p: unknown, t: string) => string })
      .qualityOf;
    const title = "CanaryStudio.24.01.15.Jane.Doe.XXX.1080p.MP4-GRP";
    expect(qualityOf(parseRelease(title), title)).toBe("WEBDL-1080p");
    // a mismatched kind or a malformed ref never resolves
    expect(await orchestrator.resolveTarget(`adult-movie:${scene}`)).toBeNull();
    expect(await orchestrator.resolveTarget("adult-scene:not-a-uuid")).toBeNull();
    await enable("0");
    expect(await orchestrator.resolveTarget(ref)).toBeNull();
  });

  it("resolves a movie by title and year", async () => {
    await enable("1");
    const repo = new AdultRepository(ctx.handle.db);
    const movie = await repo.createItem({ kind: "movie", title: "Canary Feature", releaseDate: "2019-03-01" });
    const resolved = await orchestrator.resolveTarget(`adult-movie:${movie}`);
    expect(resolved?.intent).toMatchObject({ domain: "adult", title: "Canary Feature", year: 2019, categories: [6000] });
    const title = "Canary.Feature.2019.XXX.1080p.WEBRip-GRP";
    expect(resolved!.matcher!.matchIdentity(parseRelease(title), title, resolved!.target).ok).toBe(true);
  });
});

describe("StashDB scene import", () => {
  it("upserts the studio with its network, the performers and the scene, idempotently", async () => {
    const { importStashScene } = await import("@mediarr/adult");
    const repo = new AdultRepository(ctx.handle.db);
    const scene = {
      id: "stash-1",
      title: "Pool Party",
      release_date: "2024-01-15",
      duration: 1800,
      studio: { id: "st1", name: "Canary Studio", parent: { id: "n1", name: "Canary Network" } },
      performers: [{ as: "JD", performer: { id: "p1", name: "Jane Doe", aliases: ["J. Doe"] } }],
    };
    const first = await importStashScene(repo, scene, true);
    expect(await importStashScene(repo, scene, true)).toBe(first);
    const item = await repo.item(first);
    expect(item).toMatchObject({
      stashdbId: "stash-1",
      releaseDate: "2024-01-15",
      studio: { name: "Canary Studio" },
      performers: [{ name: "Jane Doe", asName: "JD" }],
      wanted: true,
    });
    const studios = await repo.listStudios();
    expect(studios.map((s) => s.name).sort()).toEqual(["Canary Network", "Canary Studio"]);
    expect(studios.find((s) => s.name === "Canary Studio")?.parentIdentityId).toBe(
      studios.find((s) => s.name === "Canary Network")?.identityId
    );
  });
});
