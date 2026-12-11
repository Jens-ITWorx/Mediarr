import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildPolicyScopeChain, PolicyRepository, type PolicyDescriptor } from "./policy.js";

/**
 * M27 read-through contract: FIVE qualitatively different domains (movie representation, music/slskd
 * acquisition, podcast MonitorableSource, creator/YouTube source, audiobook representation) all resolve
 * their effective policy through the ONE canonical PolicyRepository.effectiveFor — no domain implements
 * its own inheritance. Each domain only differs in the DESCRIPTOR it builds; the engine is shared.
 */
let ctx: TestDbContext;
let repo: PolicyRepository;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  repo = new PolicyRepository(ctx.handle.db);
});
afterEach(async () => {
  await ctx.cleanup();
});

describe("one canonical policy service resolves every domain", () => {
  it("builds the canonical chain shape from a descriptor", () => {
    expect(buildPolicyScopeChain({ domain: "movie", entityId: "m1", editionId: "ed1", representationId: "2160p", tags: ["Remux"] }).map((n) => n.scopeType)).toEqual([
      "global",
      "domain",
      "tag",
      "entity",
      "edition",
      "representation",
    ]);
  });

  it("movie representation: tag override wins over domain, with provenance (the owner example)", async () => {
    await repo.setFields({ scopeType: "global", scopeId: null }, { qualityProfile: "SD" });
    await repo.setFields({ scopeType: "domain", scopeId: "movie" }, { qualityProfile: "1080p" });
    await repo.setFields({ scopeType: "tag", scopeId: "Remux" }, { qualityProfile: "Remux-2160p" }, { priority: 5 });

    const d: PolicyDescriptor = { domain: "movie", tags: ["Remux"], entityId: "m1", editionId: "ed1", representationId: "2160p" };
    const eff = await repo.effectiveFor(d);
    expect(eff.fields.qualityProfile).toBe("Remux-2160p");
    expect(eff.provenance.qualityProfile!.scopeType).toBe("tag");
    expect(eff.provenance.qualityProfile!.scopeId).toBe("Remux");
  });

  it("music / slskd acquisition: source override over domain", async () => {
    await repo.setFields({ scopeType: "domain", scopeId: "music" }, { minBitrate: 320, preferFormat: "mp3" });
    await repo.setFields({ scopeType: "source", scopeId: "slskd-1" }, { preferFormat: "flac" });
    const eff = await repo.effectiveFor({ domain: "music", sourceId: "slskd-1", entityId: "album1" });
    expect(eff.fields).toMatchObject({ minBitrate: 320, preferFormat: "flac" });
    expect(eff.provenance.preferFormat!.scopeType).toBe("source");
  });

  it("podcast MonitorableSource: conditional policy applies from entity context", async () => {
    await repo.setFields({ scopeType: "domain", scopeId: "podcast" }, { retentionKeepRecent: 10 });
    await repo.setFields({ scopeType: "source", scopeId: "podsrc-1" }, { retentionKeepRecent: 50 }, { conditions: [{ path: "explicit", op: "eq", value: false }] });
    const clean = await repo.effectiveFor({ domain: "podcast", sourceId: "podsrc-1", entityId: "show1" }, { explicit: false });
    expect(clean.fields.retentionKeepRecent).toBe(50);
    const explicit = await repo.effectiveFor({ domain: "podcast", sourceId: "podsrc-1", entityId: "show1" }, { explicit: true });
    expect(explicit.fields.retentionKeepRecent).toBe(10); // condition fails → inherit domain
  });

  it("creator / YouTube source: entity override + version tracked", async () => {
    await repo.setFields({ scopeType: "domain", scopeId: "creator" }, { representation: "archive" });
    await repo.setFields({ scopeType: "entity", scopeId: "vid1" }, { representation: "audio" });
    const eff = await repo.effectiveFor({ domain: "creator", sourceId: "chan-1", entityId: "vid1" });
    expect(eff.fields.representation).toBe("audio");
    expect(eff.provenance.representation!.scopeType).toBe("entity");
    expect(eff.policyVersion).toMatch(/^[0-9a-f]{16}$/);
  });

  it("audiobook representation: representation-level override is the most specific", async () => {
    await repo.setFields({ scopeType: "domain", scopeId: "audiobook" }, { generateM4B: false });
    await repo.setFields({ scopeType: "representation", scopeId: "rep1" }, { generateM4B: true });
    const eff = await repo.effectiveFor({ domain: "audiobook", entityId: "ab-ed1", representationId: "rep1" });
    expect(eff.fields.generateM4B).toBe(true);
    expect(eff.provenance.generateM4B!.scopeType).toBe("representation");
  });

  it("all five descriptors resolve through the same repo instance (no per-domain engine)", async () => {
    await repo.setFields({ scopeType: "global", scopeId: null }, { monitored: true });
    for (const domain of ["movie", "music", "podcast", "creator", "audiobook"]) {
      const eff = await repo.effectiveFor({ domain, entityId: `${domain}-1` });
      expect(eff.fields.monitored).toBe(true); // the one global default reaches every domain
    }
  });
});
