import { describe, expect, it } from "vitest";
import {
  candidateFormatTier,
  evaluateAlbumCompleteness,
  rankSoulseekCandidates,
  scorePeer,
  type SoulseekPolicy,
  type WantedTrack,
} from "./matching.js";
import type { PeerCandidate, PeerFile } from "./types.js";

function file(filename: string, ext: string, size = 30_000_000): PeerFile {
  return { filename, sizeBytes: size, extension: ext };
}
function candidate(username: string, files: PeerFile[], over: Partial<PeerCandidate> = {}): PeerCandidate {
  return {
    id: username,
    username,
    online: true,
    hasFreeUploadSlot: true,
    uploadSpeed: 5 * 1024 * 1024,
    queueLength: 0,
    folder: `/music/${username}`,
    files,
    totalSizeBytes: files.reduce((n, f) => n + f.sizeBytes, 0),
    audioFileCount: files.filter((f) => f.extension && ["flac", "mp3"].includes(f.extension)).length,
    observedAt: new Date().toISOString(),
    ...over,
  };
}

const wanted3: WantedTrack[] = [
  { id: "t1", trackNumber: 1, discNumber: 1, title: "Speak to Me", durationSeconds: 90 },
  { id: "t2", trackNumber: 2, discNumber: 1, title: "Breathe", durationSeconds: 163 },
  { id: "t3", trackNumber: 3, discNumber: 1, title: "On the Run", durationSeconds: 216 },
];

const POLICY: SoulseekPolicy = { requireComplete: true, minFormatTier: "lossless" };

describe("completeness + format tier", () => {
  it("enforces an explicit lossy rendition instead of preferring a higher lossless claim", () => {
    const offers = ["flac", "mp3"].map((ext) => candidate(ext, wanted3.map((track) => file(`/m/0${track.trackNumber} ${track.title}.${ext}`, ext))));
    const minimum: SoulseekPolicy = { requireComplete: true, minFormatTier: "lossy" };
    expect(rankSoulseekCandidates(offers, wanted3, minimum).winner?.candidate.username).toBe("flac");
    const result = rankSoulseekCandidates(offers, wanted3, { ...minimum, renditionTarget: { version: 1, tier: "lossy", codec: "mp3" } });
    expect(result.winner?.candidate.username).toBe("mp3");
    expect(result.evaluations.find((row) => row.candidate.username === "flac")?.rejections.join(" ")).toMatch(/rendition target/);
    const ambiguous = candidate("container", wanted3.map((track) => file(`/m/0${track.trackNumber} ${track.title}.m4a`, "m4a")), { audioFileCount: 3 });
    expect(rankSoulseekCandidates([ambiguous], wanted3, { ...minimum, renditionTarget: { version: 1, tier: "lossy" } }).winner).toBeNull();
  });
  it("counts matched vs missing tracks and flags completeness", () => {
    const full = candidate("full", [file("/m/01 Speak to Me.flac", "flac"), file("/m/02 Breathe.flac", "flac"), file("/m/03 On the Run.flac", "flac")]);
    const cov = evaluateAlbumCompleteness(full, wanted3);
    expect(cov.matchedTracks).toBe(3);
    expect(cov.complete).toBe(true);

    const partial = candidate("partial", [file("/m/01 Speak to Me.flac", "flac"), file("/m/02 Breathe.flac", "flac")]);
    const cov2 = evaluateAlbumCompleteness(partial, wanted3);
    expect(cov2.matchedTracks).toBe(2);
    expect(cov2.complete).toBe(false);
    expect(cov2.missingTracks).toEqual(["On the Run"]);
  });

  it("detects lossless vs lossy tier", () => {
    expect(candidateFormatTier(candidate("a", [file("x.flac", "flac")]))).toBe("lossless");
    expect(candidateFormatTier(candidate("b", [file("x.mp3", "mp3")]))).toBe("lossy");
    expect(candidateFormatTier(candidate("c", [file("x.txt", "txt")]))).toBe("none");
  });
});

describe("peer scoring — reliability NEVER overrides media correctness", () => {
  it.each(["mp3", "m4a", "mp4"])("does not use a %s container digit as missing track evidence", (extension) => {
    const number = extension === "mp3" ? 3 : 4;
    const wanted: WantedTrack[] = [{ id: "missing", discNumber: 1, trackNumber: number, title: "Wanted Canonical Song", durationSeconds: 180 }];
    const evidence = evaluateAlbumCompleteness(candidate("unrelated", [file(`/m/Unrelated Bonus.${extension}`, extension)]), wanted);
    expect(evidence.matchedTracks).toBe(0);
    expect(evidence.complete).toBe(false);
  });

  it("a fast WRONG album loses to a slower CORRECT album", () => {
    const fastWrong = candidate("fast", [file("/m/Some Other Album 01.flac", "flac"), file("/m/Some Other 02.flac", "flac")], { uploadSpeed: 50 * 1024 * 1024 });
    const slowRight = candidate("slow", [file("/m/01 Speak to Me.flac", "flac"), file("/m/02 Breathe.flac", "flac"), file("/m/03 On the Run.flac", "flac")], { uploadSpeed: 1 * 1024 * 1024, queueLength: 3 });
    const { winner } = rankSoulseekCandidates([fastWrong, slowRight], wanted3, POLICY);
    expect(winner?.candidate.username).toBe("slow"); // correctness wins over speed
  });

  it("peer reliability only breaks ties among media-correct candidates", () => {
    const files = [file("/m/01 Speak to Me.flac", "flac"), file("/m/02 Breathe.flac", "flac"), file("/m/03 On the Run.flac", "flac")];
    const a = candidate("reliable", files, { uploadSpeed: 3 * 1024 * 1024 });
    const b = candidate("flaky", files.map((f) => ({ ...f })), { uploadSpeed: 3 * 1024 * 1024 });
    const history = new Map([["reliable", { successes: 5, failures: 0 }], ["flaky", { successes: 0, failures: 4 }]]);
    const { winner } = rankSoulseekCandidates([b, a], wanted3, POLICY, history);
    expect(winner?.candidate.username).toBe("reliable");
  });

  it("ignored peers are excluded", () => {
    const c = candidate("blocked", [file("/m/01 Speak to Me.flac", "flac")]);
    expect(scorePeer({ candidate: c, ignoredPeers: ["blocked"] })).toBeLessThan(0);
  });
});

describe("policy gating", () => {
  it("rejects a lossy candidate when lossless is required, and an incomplete album when completeness is required", () => {
    const lossy = candidate("lossy", [file("/m/01 Speak to Me.mp3", "mp3"), file("/m/02 Breathe.mp3", "mp3"), file("/m/03 On the Run.mp3", "mp3")]);
    const incomplete = candidate("inc", [file("/m/01 Speak to Me.flac", "flac")]);
    const { winner, evaluations } = rankSoulseekCandidates([lossy, incomplete], wanted3, POLICY);
    expect(winner).toBeNull();
    expect(evaluations.find((e) => e.candidate.username === "lossy")?.rejections.join()).toMatch(/below required lossless/);
    expect(evaluations.find((e) => e.candidate.username === "inc")?.rejections.join()).toMatch(/missing expected track/);
  });

  it("missing-track fallback: a single wanted track can be satisfied by a matching file", () => {
    const one: WantedTrack[] = [{ id: "t7", trackNumber: 7, discNumber: 1, title: "Money", durationSeconds: 382 }];
    const cand = candidate("peer", [file("/m/07 Money.flac", "flac")]);
    const { winner } = rankSoulseekCandidates([cand], one, POLICY);
    expect(winner?.completeness.complete).toBe(true);
  });
});
