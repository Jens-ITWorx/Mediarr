import { describe, expect, it, vi } from "vitest";
import type { Db } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import type { AudiobookQualityPolicy } from "@mediarr/contracts";
import type { ReleaseGroup } from "@mediarr/indexers";
import {
  DecisionEngine,
  type DecisionPolicy,
  type DecisionTarget,
  type DomainMatcher,
} from "./decision.js";
import { createAudiobookDomainMatcher } from "./audiobook-quality-policy.js";

const policy: DecisionPolicy = {
  profileId: "audio-profile",
  allowedQualities: ["WEBDL-1080p", "WEBDL-2160p"],
  cutoff: "WEBDL-2160p",
  upgradesAllowed: true,
  minFormatScore: 0,
  cutoffFormatScore: null,
  formatScores: {},
  sizeLimits: {},
  minimumSeeders: 0,
  delay: {
    preferredProtocol: "either",
    torrentDelayMinutes: 0,
    usenetDelayMinutes: 0,
    bypassAboveFormatScore: null,
  },
  formats: [],
};
const target = {
  resourceRef: "audiobook-edition:edition",
  domain: "audiobook",
  title: "Example",
} satisfies DecisionTarget;
function group(title: string, sizeBytes: number | null = 100): ReleaseGroup {
  return {
    key: title,
    title,
    sizeBytes,
    bestSeeders: 12,
    infohash: null,
    sources: [
      {
        indexerId: "indexer",
        indexerName: "Indexer",
        title,
        sizeBytes,
        publishDate: null,
        seeders: 12,
        leechers: 0,
        categories: [],
        flags: [],
        protocol: "torrent",
        downloadUrl: null,
        magnetUrl: null,
        infohash: null,
        guid: title,
      },
    ],
  };
}
const engine = new DecisionEngine({} as Db);
it("ST023 keeps the M4B convention separate from its AAC codec claim", () => {
  const matcher = createAudiobookDomainMatcher(() => ({ ok: true }));
  const run = (title: string) =>
    engine.evaluate(
      [group(title)],
      target,
      {
        ...policy,
        audioPolicy: {
          version: 1,
          target: { version: 1, tier: "lossy", codec: "aac" },
          container: "m4b",
        },
      },
      matcher
    )[0]!;
  expect(run("Example.AAC.M4B").accepted).toBe(true);
  expect(run("Example.AAC.M4A").accepted).toBe(false);
  expect(run("Example.AAC").rejections.join(" ")).toMatch(/M4B.*unknown/);
  expect(run("Example.M4B").accepted).toBe(false);
});

describe("OM050 unabridged-only preference", () => {
  const matcher = createAudiobookDomainMatcher(() => ({ ok: true }));
  const run = (title: string, unabridgedOnly?: boolean) =>
    engine.evaluate(
      [group(title)],
      target,
      {
        ...policy,
        audioPolicy: {
          version: 1,
          target: { version: 1, tier: "lossy", codec: "aac" },
          ...(unabridgedOnly === undefined ? {} : { unabridgedOnly }),
        },
      },
      matcher
    )[0]!;
  it("rejects an explicitly abridged release only when the profile asks for unabridged", () => {
    expect(run("Example.Abridged.AAC", true).accepted).toBe(false);
    expect(run("Example.Abridged.AAC", true).rejections.join(" ")).toMatch(/abridged/);
    expect(run("Example.Abridged.AAC", false).accepted).toBe(true);
    expect(run("Example.Abridged.AAC").accepted).toBe(true);
  });
  it("keeps unabridged and unmarked releases and records the title claim as evidence", () => {
    const unabridged = run("Example.Unabridged.AAC", true);
    expect(unabridged.accepted).toBe(true);
    expect(unabridged.evidence?.["abridgement"]).toBe("unabridged");
    const unmarked = run("Example.AAC", true);
    expect(unmarked.accepted).toBe(true);
    expect(unmarked.evidence?.["abridgement"]).toBeUndefined();
    expect(run("Example.Abridged.AAC").evidence?.["abridgement"]).toBe("abridged");
  });
});

describe("domain policy isolation", () => {
  const matcher: DomainMatcher = {
    nonVideo: true,
    matchIdentity: () => ({ ok: true }),
    evaluateDomainPolicy: () => ({
      domain: "audiobook",
      rejections: [],
      qualityRank: 1,
      revisionRank: 0,
      sizeEvaluation: { rejections: [], preference: 0 },
      evidence: { audioRendition: { stage: "claim", status: "matches" } },
    }),
  };
  it("uses domain ranks rather than video quality and PROPER/repack/version bonuses", () => {
    const candidates = engine.evaluate(
      [group("Example.AAC.1080p.WEB-DL"), group("Example.AAC.2160p.WEB-DL.PROPER.REPACK.v3")],
      target,
      policy,
      matcher
    );
    expect(candidates.map((candidate) => candidate.accepted)).toEqual([true, true]);
    expect(candidates.map((candidate) => candidate.scoreTuple)).toEqual([
      [1, 0, 0, 0, 0, 12],
      [1, 0, 0, 0, 0, 12],
    ]);
    expect(candidates[0]?.evidence).toEqual({
      audioRendition: { stage: "claim", status: "matches" },
    });
  });
  it("does not fall back to video size policies or rate preferences with a domain hook", () => {
    const candidates = engine.evaluate(
      [group("Example.AAC.1080p.WEB-DL")],
      target,
      {
        ...policy,
        sizeLimits: { "WEBDL-1080p": { minGb: 100 }, "WEBDL-2160p": { unit: "MiB/min", min: 10 } },
      },
      matcher
    );
    expect(candidates[0]?.rejections).toEqual([]);
    expect(candidates[0]?.scoreTuple).toEqual([1, 0, 0, 0, 0, 12]);
  });
  it("uses the hook's size preference rather than consulting video size policies", () => {
    const [candidate] = engine.evaluate([group("Example.AAC")], target, policy, {
      ...matcher,
      evaluateDomainPolicy: () => ({
        domain: "audiobook",
        rejections: [],
        qualityRank: 1,
        revisionRank: 0,
        sizeEvaluation: { rejections: [], preference: 17 },
      }),
    });
    expect(candidate?.scoreTuple).toEqual([1, 0, 0, 0, 17, 12]);
  });
  it("refuses Audiobook evaluation without an explicit domain policy hook", () => {
    expect(
      engine.evaluate([group("Example.AAC.1080p.WEB-DL")], target, policy, {
        nonVideo: true,
        matchIdentity: () => ({ ok: true }),
      })[0]?.accepted
    ).toBe(false);
  });
  it("preserves the exact legacy video rank/revision/size tuple", () => {
    const [candidate] = engine.evaluate(
      [group("Example.1080p.WEB-DL.PROPER")],
      {
        ...target,
        domain: "movie",
        resourceRef: "movie:example",
      },
      policy
    );
    expect(candidate?.accepted).toBe(true);
    expect(candidate?.scoreTuple).toEqual([10, 0, 2, 0, 12]);
    expect(candidate?.evidence).toBeUndefined();
    expect(Object.hasOwn(policy, "audioPolicy")).toBe(false);
  });
  it("preserves legacy GiB rejection text and non-video callers without a hook", () => {
    const [candidate] = engine.evaluate(
      [group("Example.1080p.WEB-DL.PROPER")],
      { ...target, domain: "book" },
      {
        ...policy,
        sizeLimits: { "WEBDL-1080p": { minGb: 1 } },
      },
      { nonVideo: true, matchIdentity: () => ({ ok: true }) }
    );
    expect(candidate?.rejections).toEqual(["size 0.0GB below minimum 1GB for WEBDL-1080p"]);
    expect(candidate?.scoreTuple).toEqual([10, 0, 2, 0, 12]);
  });
  it("preserves the optional legacy video rate-preference tuple entry", () => {
    const [candidate] = engine.evaluate(
      [group("Example.1080p.WEB-DL.PROPER", 100 * 1024 ** 2)],
      {
        ...target,
        domain: "movie",
        durationFacts: {
          movie: {
            minutes: 2,
            identityId: "movie",
            sourceProvider: "fixture",
            sourceId: null,
            fetchedAt: "2026-01-01T00:00:00Z",
          },
        },
      },
      {
        ...policy,
        sizeLimits: { "WEBDL-1080p": { unit: "MiB/min", min: 1, preferred: 75, max: 100 } },
      }
    );
    expect(candidate?.accepted).toBe(true);
    expect(candidate?.scoreTuple).toEqual([10, 0, 2, 0, -25, 12]);
  });
  it.each([
    () => null,
    () => ({
      domain: "book",
      rejections: [],
      qualityRank: 1,
      revisionRank: 0,
      sizeEvaluation: { rejections: [], preference: 0 },
    }),
    () => ({
      domain: "audiobook",
      rejections: [],
      qualityRank: NaN,
      revisionRank: 0,
      sizeEvaluation: { rejections: [], preference: 0 },
    }),
    () => ({
      domain: "audiobook",
      rejections: [],
      qualityRank: 1,
      revisionRank: 0,
      sizeEvaluation: { rejections: [], preference: Infinity },
    }),
    () => {
      throw new Error("private implementation detail");
    },
  ])("fails closed without fallback on invalid domain hook output %#", (hook) => {
    const [candidate] = engine.evaluate(
      [group("Example.AAC.2160p.WEB-DL.PROPER")],
      target,
      policy,
      {
        ...matcher,
        evaluateDomainPolicy: hook as NonNullable<DomainMatcher["evaluateDomainPolicy"]>,
      }
    );
    expect(candidate?.accepted).toBe(false);
    expect(candidate?.rejections).toContain("Domain policy configuration is invalid");
    expect(candidate?.scoreTuple).toEqual([0, 0, 0, 0, 0, 12]);
    expect(JSON.stringify(candidate)).not.toContain("private implementation detail");
  });
  it("refuses a hook on a matcher not explicitly marked nonVideo", () => {
    const [candidate] = engine.evaluate([group("Example.AAC.2160p.WEB-DL")], target, policy, {
      ...matcher,
      nonVideo: false,
    });
    expect(candidate?.accepted).toBe(false);
    expect(candidate?.scoreTuple[0]).toBe(0);
  });
});

describe("Audiobook claim policy", () => {
  it("retains conflicting Vorbis claims and supports exact explicit Vorbis and PCM codec goals", () => {
    const matcher = createAudiobookDomainMatcher(() => ({ ok: true }));
    for (const [title, codec, tier, accepted] of [
      ["Example.AAC.Vorbis", "aac", "lossy", false],
      ["Example.Vorbis", "vorbis", "lossy", true],
      ["Example.pcm_s16le", "pcm_s16le", "lossless", true],
      ["Example.notpcm_s16le", "pcm_s16le", "lossless", false],
      ["Example.pcm_s16le\u00e9", "pcm_s16le", "lossless", false],
      ["Example.pcm_s16le\u0301", "pcm_s16le", "lossless", false],
      ["Example.AAC.pcm_s16le", "aac", "lossy", false],
    ] as const) {
      expect(
        engine.evaluate(
          [group(title)],
          target,
          { ...policy, audioPolicy: { version: 1, target: { version: 1, tier, codec } } },
          matcher
        )[0]?.accepted,
        title
      ).toBe(accepted);
    }
  });
  const audioPolicy: AudiobookQualityPolicy = {
    version: 1,
    target: { version: 1, tier: "lossy", codec: "aac" },
  };
  const audioMatcher = createAudiobookDomainMatcher(() => ({ ok: true }));
  const audio = (title: string, size: number | null = 100, patch: Partial<DecisionPolicy> = {}) =>
    engine.evaluate(
      [group(title, size)],
      target,
      { ...policy, audioPolicy, ...patch },
      audioMatcher
    )[0]!;

  it.each([
    ["mp3", "lossy"],
    ["aac", "lossy"],
    ["opus", "lossy"],
    ["flac", "lossless"],
    ["alac", "lossless"],
    ["ape", "lossless"],
  ] as const)("supports the explicit %s codec goal", (codec, tier) => {
    expect(
      audio(`Example.${codec}`, 100, {
        audioPolicy: { version: 1, target: { version: 1, tier, codec } },
      }).accepted
    ).toBe(true);
  });
  it.each(["AAC", "aac", "[AaC]", "_AAC_", "M4B.AAC", "AAC.AAC"])(
    "matches only explicit codec word claims: %s",
    (title) => {
      const candidate = audio(`Example.${title}`);
      expect(candidate.accepted).toBe(true);
      expect(candidate.scoreTuple).toEqual([1, 0, 0, 0, 0, 12]);
      expect(candidate.evidence?.["audioRendition"]).toEqual({
        stage: "claim",
        status: "matches",
        codecs: ["aac"],
        target: audioPolicy.target,
      });
      expect(JSON.stringify(candidate.evidence)).not.toMatch(/observed|certified/);
    }
  );
  it.each([
    "M4B",
    "M4A",
    "WAV",
    "OGG",
    "WV",
    "lossless",
    "audio",
    "notAAC",
    "AACplus",
    "AAC1",
    "\u00e9AAC",
    "e\u0301AAC",
    "AAC\u0301",
    "",
  ])("holds unknown/container/non-word claims for review: %s", (title) => {
    const candidate = audio(`Example.${title}`);
    expect(candidate.accepted).toBe(false);
    expect(candidate.rejections.join(" ")).toContain("unknown; review");
    expect(candidate.evidence?.["audioRendition"]).toMatchObject({
      stage: "claim",
      status: "unknown",
      codecs: [],
    });
    expect(candidate.scoreTuple[0]).toBe(0);
  });
  it.each(["mp3", "opus", "flac", "alac", "ape", "AAC.FLAC", "FLAC.AAC", "AAC.MP3"])(
    "rejects any known conflicting codec without borrowing the first claim: %s",
    (title) => {
      const candidate = audio(`Example.${title}`);
      expect(candidate.accepted).toBe(false);
      expect(candidate.evidence?.["audioRendition"]).toMatchObject({
        stage: "claim",
        status: "mismatch",
      });
    }
  );
  it("keeps tier-only goals exact, rather than a minimum or a codec allowlist", () => {
    const lossless = { version: 1, target: { version: 1, tier: "lossless" } } as const;
    expect(audio("Example.FLAC.ALAC.APE", 100, { audioPolicy: lossless }).accepted).toBe(true);
    expect(audio("Example.FLAC.AAC", 100, { audioPolicy: lossless }).accepted).toBe(false);
    expect(
      audio("Example.FLAC", 100, {
        audioPolicy: { version: 1, target: { version: 1, tier: "lossy" } },
      }).accepted
    ).toBe(false);
  });
  it.each(["WV", "WavPack"])("holds a hybrid WavPack claim beside a known codec: %s", (unknown) => {
    for (const [codec, tier] of [
      ["aac", "lossy"],
      ["flac", "lossless"],
    ] as const) {
      const candidate = audio(`Example.${codec}.${unknown}`, 100, {
        audioPolicy: { version: 1, target: { version: 1, tier, codec } },
      });
      expect(candidate.accepted).toBe(false);
      expect(candidate.evidence?.["audioRendition"]).toMatchObject({
        stage: "claim",
        status: "unknown",
      });
    }
  });
  it.each([
    undefined,
    null,
    {},
    { version: 2, target: audioPolicy.target },
    { ...audioPolicy, sizeBytes: {} },
    { ...audioPolicy, sizeBytes: { min: 2, max: 1 } },
    { ...audioPolicy, sizeBytes: { max: Infinity } },
  ])("rejects missing or malformed current policy %#", (value) => {
    expect(
      audio("Example.AAC", 100, { audioPolicy: value as AudiobookQualityPolicy }).accepted
    ).toBe(false);
  });
  it("refuses a non-Audiobook target even with a valid audio policy", () => {
    expect(
      engine.evaluate(
        [group("Example.AAC")],
        { ...target, domain: "book" },
        { ...policy, audioPolicy },
        audioMatcher
      )[0]?.accepted
    ).toBe(false);
  });
  it("bounds the entire title before extracting a matching early token", () => {
    expect(audio(`AAC.${"x".repeat(16 * 1024)}`).accepted).toBe(false);
    expect(audio(`AAC.${"\u00e9".repeat(8192)}`).accepted).toBe(false);
    expect(audio(`AAC.${"x".repeat(16 * 1024 - 4)}`).accepted).toBe(true);
  });
  it.each([null, NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 99, 201])(
    "rejects missing/invalid/outside bounded byte sizes: %s",
    (size) => {
      expect(
        audio("Example.AAC", size, {
          audioPolicy: { ...audioPolicy, sizeBytes: { min: 100, max: 200 } },
        }).accepted
      ).toBe(false);
    }
  );
  it.each([100, 200])(
    "accepts inclusive byte boundaries %s without a video size fallback",
    (size) => {
      const candidate = audio("Example.AAC.1080p.WEB-DL", size, {
        audioPolicy: { ...audioPolicy, sizeBytes: { min: 100, max: 200 } },
        sizeLimits: { "WEBDL-1080p": { maxGb: 0 } },
      });
      expect(candidate.accepted).toBe(true);
      expect(candidate.evidence?.["sizePolicy"]).toEqual({
        unit: "bytes",
        limits: { min: 100, max: 200 },
        sizeBytes: size,
      });
    }
  );
  it("does not require known size without explicit audio byte bounds", () => {
    expect(audio("Example.AAC", null).accepted).toBe(true);
    expect(
      audio("Example.AAC", 0, { audioPolicy: { ...audioPolicy, sizeBytes: { min: 0 } } }).accepted
    ).toBe(true);
  });
  it("retains caller identity admission and its evidence", () => {
    const matchIdentity = vi.fn(() => ({
      ok: false,
      reason: "wrong Edition",
      evidence: { identity: "current" },
    }));
    const candidate = engine.evaluate(
      [group("Other.AAC")],
      target,
      { ...policy, audioPolicy },
      createAudiobookDomainMatcher(matchIdentity)
    )[0]!;
    expect(matchIdentity).toHaveBeenCalledOnce();
    expect(candidate.accepted).toBe(false);
    expect(candidate.rejections).toContain("wrong Edition");
    expect(candidate.evidence).toMatchObject({
      identity: "current",
      audioRendition: { stage: "claim" },
    });
  });
  it("still applies custom format domains/scores and minimum score", () => {
    const formats: DecisionPolicy["formats"] = [
      {
        id: "fav",
        name: "Preferred",
        mediaDomains: ["audiobook"],
        spec: { conditions: [{ type: "title", patterns: ["Preferred"] }] },
      },
      {
        id: "video",
        name: "Video only",
        mediaDomains: ["movie"],
        spec: { conditions: [{ type: "title", patterns: ["Preferred"] }] },
      },
    ];
    const patch = { formats, formatScores: { fav: 20, video: 1000 }, minFormatScore: 10 };
    expect(audio("Example.AAC", 100, patch).accepted).toBe(false);
    const matched = audio("Example.AAC.Preferred", 100, patch);
    expect(matched.accepted).toBe(true);
    expect(matched.formatScore).toBe(20);
    expect(matched.matchedFormats.map((format) => format.id)).toEqual(["fav"]);
  });
  it("still applies prepared restrictions including preference ranking", () => {
    const releaseRestrictions: NonNullable<DecisionPolicy["releaseRestrictions"]> = {
      context: {
        resourceRefs: [target.resourceRef],
        domains: ["audiobook"],
        tagIds: [],
        profileId: policy.profileId,
      },
      rules: [
        {
          id: "rule",
          name: "avoid",
          version: 1,
          configurationDigest: "digest",
          spec: {
            name: "avoid",
            enabled: true,
            mode: "reject",
            scope: { type: "domain", id: "audiobook" },
            alternatives: [{ type: "phrase", value: "Bad" }],
            preferenceScore: 0,
          },
        },
      ],
    };
    expect(audio("Example.AAC.Bad", 100, { releaseRestrictions }).accepted).toBe(false);
    const rule = releaseRestrictions.rules[0]!;
    const preferred = audio("Example.AAC.Favourite", 100, {
      releaseRestrictions: {
        ...releaseRestrictions,
        rules: [
          {
            ...rule,
            spec: {
              ...(rule.spec as object),
              mode: "prefer",
              preferenceScore: 30,
              alternatives: [{ type: "phrase", value: "Favourite" }],
            },
          },
        ],
      },
    });
    expect(preferred.accepted).toBe(true);
    expect(preferred.scoreTuple).toEqual([1, 0, 30, 0, 0, 0, 12]);
  });
  it("still applies seeders, protocol and release age delay", () => {
    expect(audio("Example.AAC", 100, { minimumSeeders: 13 }).accepted).toBe(false);
    const unknown = group("Example.AAC");
    unknown.sources[0]!.protocol = "unknown";
    expect(
      engine.evaluate([unknown], target, { ...policy, audioPolicy }, audioMatcher)[0]?.rejections
    ).toContain("release protocol is unknown");
    const recent = group("Example.AAC");
    recent.sources[0]!.publishDate = new Date().toISOString();
    const [delayed] = engine.evaluate(
      [recent],
      target,
      { ...policy, audioPolicy, delay: { ...policy.delay, torrentDelayMinutes: 10 } },
      audioMatcher
    );
    expect(delayed?.pending).toBe(true);
    expect(delayed?.accepted).toBe(false);
    expect(delayed?.pendingUntil).toBeDefined();
    const usenet = group("Example.AAC");
    usenet.sources[0]!.protocol = "usenet";
    expect(
      engine.evaluate(
        [usenet],
        target,
        {
          ...policy,
          audioPolicy,
          minimumSeeders: 99,
          delay: { ...policy.delay, preferredProtocol: "usenet" },
        },
        audioMatcher
      )[0]?.scoreTuple
    ).toEqual([1, 0, 0, 1, 0, 0]);
  });
  it("persists a legacy policy without injecting audio fields or changing its fingerprint", async () => {
    const ctx = await createSqliteTestDb();
    try {
      const decision = await new DecisionEngine(ctx.handle.db).decide(
        [group("Example.1080p.WEB-DL.PROPER")],
        { ...target, domain: "movie", resourceRef: "movie:example" },
        policy,
        { correlationId: "legacy" }
      );
      expect(decision.configFingerprint).toBe("065e92f10f5788be");
      expect(decision.winner?.scoreTuple).toEqual([10, 0, 2, 0, 12]);
    } finally {
      await ctx.cleanup();
    }
  });
});
