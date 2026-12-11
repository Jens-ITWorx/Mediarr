import { describe, expect, it } from "vitest";
import {
  readDomainProfileStartpoints,
  domainProfileCreation,
  readComicArchiveProfile,
} from "./domain-profile-startpoints.js";
const root = "11111111-1111-4111-8111-111111111111",
  series = "22222222-2222-4222-8222-222222222222";
const input = () => ({
  startpoints: [
    {
      id: "music-flac",
      domain: "music",
      model: "representation-profile",
      createPath: "/representation-profiles",
      name: "Music FLAC",
      requiredRootDomain: "music",
      audioTarget: { version: 1, tier: "lossless", codec: "flac" },
      upgradeCutoff: null,
    },
    {
      id: "music-mp3-320",
      domain: "music",
      model: "representation-profile",
      createPath: "/representation-profiles",
      name: "Music MP3 320",
      requiredRootDomain: "music",
      audioTarget: { version: 1, tier: "lossy", codec: "mp3" },
      upgradeCutoff: { minBitrateKbps: 320 },
    },
    {
      id: "audiobook-m4b",
      domain: "audiobook",
      model: "audio-quality-profile",
      createPath: "/policy/profiles",
      name: "Audiobook M4B",
      audioPolicy: {
        version: 1,
        target: { version: 1, tier: "lossy", codec: "aac" },
        container: "m4b",
      },
    },
    {
      id: "comic-cbz",
      domain: "comic",
      model: "comic-quality-profile",
      createPath: "/policy/profiles",
      name: "Comics CBZ",
      comicPolicy: { version: 1, allowedFormats: ["cbz"] },
    },
  ],
  musicRoots: [{ id: root, label: "Music" }],
  musicRootsNextAfter: null,
});
describe("native domain profile starting points", () => {
  it("requires the declared four distinct native goals and refuses label/goal mismatches", () => {
    expect(readDomainProfileStartpoints(input())).not.toBeNull();
    const bad = input();
    bad.startpoints[0]!.audioTarget = { version: 1, tier: "lossy", codec: "mp3" };
    expect(readDomainProfileStartpoints(bad)).toBeNull();
    expect(
      readDomainProfileStartpoints({
        ...input(),
        startpoints: [...input().startpoints.slice(0, 3), input().startpoints[0]],
      })
    ).toBeNull();
  });
  it("requires an explicit current music root and omits the legacy-nonnullable FLAC cutoff", () => {
    const value = readDomainProfileStartpoints(input())!;
    expect(domainProfileCreation(value, "music-flac", "FLAC", null)).toBeNull();
    expect(domainProfileCreation(value, "music-flac", "FLAC", series)).toBeNull();
    const result = domainProfileCreation(value, "music-flac", "FLAC", root);
    expect(result?.path).toBe("/representation-profiles");
    expect(result?.body).toMatchObject({
      domain: "music",
      isDefault: false,
      slots: [
        {
          qualityProfileId: null,
          rootFolderId: root,
          required: true,
          audioTarget: { tier: "lossless", codec: "flac" },
        },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("upgradeCutoff");
    expect(domainProfileCreation(value, "music-mp3-320", "MP3", root)?.body).toMatchObject({
      slots: [{ upgradeCutoff: { minBitrateKbps: 320 } }],
    });
  });
  it("creates M4B and CBZ in their native quality-policy model without video or assignment fields", () => {
    const value = readDomainProfileStartpoints(input())!;
    expect(domainProfileCreation(value, "audiobook-m4b", "M4B", null)).toEqual({
      path: "/policy/profiles",
      body: {
        name: "M4B",
        audioPolicy: {
          version: 1,
          target: { version: 1, tier: "lossy", codec: "aac" },
          container: "m4b",
        },
      },
    });
    expect(domainProfileCreation(value, "comic-cbz", "CBZ", null)).toEqual({
      path: "/policy/profiles",
      body: { name: "CBZ", comicPolicy: { version: 1, allowedFormats: ["cbz"] } },
    });
    expect(domainProfileCreation(value, "music-flac", "x".repeat(81), root)).toBeNull();
    expect(domainProfileCreation(value, "comic-cbz", "x".repeat(121), null)).toBeNull();
  });
  it("keeps music-root continuation forward and bounded instead of silently selecting a root", () => {
    expect(readDomainProfileStartpoints(input(), root)).toBeNull();
    expect(readDomainProfileStartpoints({ ...input(), musicRootsNextAfter: root })).toBeNull();
    expect(
      readDomainProfileStartpoints({ ...input(), musicRoots: [], musicRootsNextAfter: null })
        ?.musicRoots
    ).toEqual([]);
  });
  it("binds archive choices to the exact series and preserves unknown/empty continuation", () => {
    const value = {
      seriesId: series,
      profileId: null,
      revision: "a".repeat(64),
      policy: null,
      policyInvalid: false,
      options: [],
      nextAfter: root,
    };
    expect(readComicArchiveProfile(value, series)?.nextAfter).toBe(root);
    expect(readComicArchiveProfile(value, root)).toBeNull();
    expect(
      readComicArchiveProfile({ ...value, policy: { version: 1, allowedFormats: ["pdf"] } }, series)
    ).toBeNull();
    expect(
      readComicArchiveProfile({ ...value, profileId: root, policyInvalid: true }, series)
        ?.policyInvalid
    ).toBe(true);
    expect(readComicArchiveProfile({ ...value, policyInvalid: true }, series)).toBeNull();
  });
});
