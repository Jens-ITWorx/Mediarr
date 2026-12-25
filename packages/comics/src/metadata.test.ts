import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository, MetadataRepository } from "@mediarr/domain";
import {
  MetadataOrchestrator,
  CredentialMissingError,
  type MetadataProvider,
  type ProviderFieldValues,
} from "@mediarr/metadata";
import { ComicRepository } from "./repository.js";
import { ComicMetadataService } from "./metadata.js";

/**
 * Comics metadata enrichment is provider-degraded: ComicVine is evidence via the shared
 * orchestrator, and the domain stays fully usable (unchanged, not blanked) when it is
 * unconfigured/down. Manual locks win over provider evidence.
 */
class FakeComicVine implements MetadataProvider {
  readonly key = "comicvine";
  readonly domains = ["comic"];
  constructor(private readonly behavior: "ok" | "unconfigured") {}
  fetch(): Promise<ProviderFieldValues> {
    if (this.behavior === "unconfigured") throw new CredentialMissingError("comicvine");
    return Promise.resolve({
      fields: { title: "The Sandman", publisher: "DC Comics / Vertigo", overview: "Dream of the Endless.", issueCount: 75, cover: "http://cv/cover.jpg" },
      aliases: [{ namespace: "comic", value: "4050-18166" }],
      confidence: 0.9,
    });
  }
}

describe("ComicMetadataService", () => {
  let ctx: TestDbContext;
  let repo: ComicRepository;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    repo = new ComicRepository(ctx.handle.db);
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it("applies ComicVine evidence to the series row when available", async () => {
    const orch = new MetadataOrchestrator(ctx.handle.db);
    orch.register(new FakeComicVine("ok"));
    const service = new ComicMetadataService(ctx.handle.db, orch);

    const id = await repo.createSeries({ title: "The Sandman", startYear: 1989 });
    const report = await service.enrichSeries(id, "foreground");
    expect(report.providersFailed).toHaveLength(0);

    const series = await repo.getSeries(id);
    expect(series?.publisher).toBe("DC Comics / Vertigo");
    expect(series?.description).toBe("Dream of the Endless.");
    expect(series?.total_issues).toBe(75);
    expect(series?.cover_url).toBe("http://cv/cover.jpg");
  });

  it("refreshes an issue by its issue number, not by the volume stored beside it", async () => {
    const orch = new MetadataOrchestrator(ctx.handle.db);
    const seen: (string | undefined)[] = [];
    orch.register({ key: "comicvine", domains: ["comic"], fetch: async (lookup) => (seen.push(lookup.aliasValue), { fields: {} }) });
    const seriesId = await repo.createSeries({ title: "The Sandman", startYear: 1989 });
    const issueId = await repo.upsertIssue(seriesId, { issueIdentifier: "1" });
    const identities = new IdentityRepository(ctx.handle.db);
    await identities.setExternalAlias(issueId, { provider: "comicvine", namespace: "comic", value: "4050-18166" });
    await identities.setExternalAlias(issueId, { provider: "comicvine", namespace: "comic-issue", value: "4000-1" });
    await new ComicMetadataService(ctx.handle.db, orch).enrichIssue(issueId);
    expect(seen).toEqual(["4000-1"]);
  });

  it("is a clean no-op when ComicVine is unconfigured — series stays usable, unchanged", async () => {
    const orch = new MetadataOrchestrator(ctx.handle.db);
    orch.register(new FakeComicVine("unconfigured"));
    const service = new ComicMetadataService(ctx.handle.db, orch);

    const id = await repo.createSeries({ title: "Local Only", publisher: "Self-Published" });
    const report = await service.enrichSeries(id);
    // unconfigured -> skipped, NOT failed
    expect(report.providersSkipped.map((p) => p.provider)).toContain("comicvine");
    expect(report.providersFailed).toHaveLength(0);
    // the series is untouched and fully usable
    const series = await repo.getSeries(id);
    expect(series?.title).toBe("Local Only");
    expect(series?.publisher).toBe("Self-Published");
  });

  it("never overwrites a manually-locked field", async () => {
    const orch = new MetadataOrchestrator(ctx.handle.db);
    orch.register(new FakeComicVine("ok"));
    const service = new ComicMetadataService(ctx.handle.db, orch);
    const metadata = new MetadataRepository(ctx.handle.db);

    const id = await repo.createSeries({ title: "The Sandman", startYear: 1989 });
    // user manually locks the publisher
    await metadata.setField(id, "publisher", "My Curated Publisher", { provider: "manual" });
    await service.enrichSeries(id, "foreground");
    // the lock wins: ComicVine's publisher did not overwrite it
    expect((await repo.getSeries(id))?.publisher).toBe("My Curated Publisher");
  });
});
