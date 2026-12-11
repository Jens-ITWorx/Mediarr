import { expect, it } from "vitest";
import type { ReleaseRestrictionSnapshot } from "@mediarr/release-engine";
import { rankSoulseekCandidates } from "./matching.js";
import type { PeerCandidate } from "./types.js";

/** Music-scoped release restrictions match the peer folder path, after media correctness. */
const wanted = [1, 2].map((n) => ({
  id: `track-${n}`,
  trackNumber: n,
  discNumber: 1,
  title: `Unique title ${n}`,
  durationSeconds: null,
}));
const peer = (username: string, folder: string, uploadSpeed = 100): PeerCandidate => ({
  id: username,
  username,
  online: true,
  hasFreeUploadSlot: true,
  uploadSpeed,
  queueLength: 0,
  folder,
  observedAt: new Date().toISOString(),
  totalSizeBytes: 2,
  audioFileCount: 2,
  files: wanted.map((track) => ({
    filename: `${folder}\\0${track.trackNumber} ${track.title}.flac`,
    extension: "flac",
    sizeBytes: 1,
  })),
});
const rule = (
  name: string,
  mode: "reject" | "require" | "prefer",
  value: string,
  preferenceScore = 0
): ReleaseRestrictionSnapshot => ({
  id: name,
  name,
  version: 1,
  configurationDigest: name,
  spec: {
    name,
    enabled: true,
    mode,
    scope: { type: "domain", id: "music" },
    alternatives: [{ type: "phrase", value }],
    preferenceScore,
  },
});
const policy = { requireComplete: true, minFormatTier: "lossless" as const };

it("rejects a peer folder whose path matches a reject rule and records the evidence", () => {
  const live = peer("fast", "@@share\\Artist\\Album (Live)", 10_000);
  const studio = peer("slow", "@@share\\Artist\\Album", 1);
  const ranked = rankSoulseekCandidates([live, studio], wanted, {
    ...policy,
    releaseRestrictions: [rule("No live", "reject", "live")],
  });
  expect(ranked.winner?.candidate.username).toBe("slow");
  const rejected = ranked.evaluations.find((e) => e.candidate.username === "fast")!;
  expect(rejected.accepted).toBe(false);
  expect(rejected.rejections).toContain('Release restriction "No live": rejected text matched');
  expect(rejected.restrictionEvidence?.[0]).toMatchObject({ ruleId: "No live", status: "matched" });
});

it("requires text in the folder path and refuses every folder without it", () => {
  const ranked = rankSoulseekCandidates([peer("a", "@@share\\Album [MP3]")], wanted, {
    ...policy,
    minFormatTier: "lossy",
    releaseRestrictions: [rule("Need 24bit", "require", "24bit")],
  });
  expect(ranked.winner).toBeNull();
  expect(ranked.evaluations[0]!.rejections).toContain(
    'Release restriction "Need 24bit": required text is missing'
  );
});

it("prefer ranks above peer quality but never above media correctness", () => {
  const preferredSlow = peer("preferred", "@@share\\Album [2015 Remaster]", 1);
  const fast = peer("fast", "@@share\\Album", 10_000);
  const ranked = rankSoulseekCandidates([fast, preferredSlow], wanted, {
    ...policy,
    releaseRestrictions: [rule("Remaster", "prefer", "remaster", 50)],
  });
  expect(ranked.winner?.candidate.username).toBe("preferred");
  // an incomplete preferred folder still loses to a complete one
  const incomplete = {
    ...preferredSlow,
    id: "partial",
    username: "partial",
    files: preferredSlow.files.slice(0, 1),
  };
  const second = rankSoulseekCandidates([incomplete, fast], wanted, {
    ...policy,
    releaseRestrictions: [rule("Remaster", "prefer", "remaster", 50)],
  });
  expect(second.winner?.candidate.username).toBe("fast");
});

it("an invalid stored rule fails closed instead of being ignored", () => {
  const ranked = rankSoulseekCandidates([peer("a", "@@share\\Album")], wanted, {
    ...policy,
    releaseRestrictions: [
      {
        id: "broken",
        name: "Broken",
        version: 1,
        configurationDigest: "x",
        spec: { name: "Broken" },
      },
    ],
  });
  expect(ranked.winner).toBeNull();
});

it("leaves the historical score tuple unchanged when no Music rule applies", () => {
  const ranked = rankSoulseekCandidates([peer("a", "@@share\\Album")], wanted, policy);
  expect(ranked.evaluations[0]!.scoreTuple).toHaveLength(4);
  expect(ranked.evaluations[0]!.restrictionEvidence).toBeUndefined();
});
