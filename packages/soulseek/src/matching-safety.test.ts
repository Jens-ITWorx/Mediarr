import { expect, it } from "vitest";
import {
  candidateFormatTier,
  evaluateAlbumCompleteness,
  rankSoulseekCandidates,
} from "./matching.js";
import type { PeerCandidate } from "./types.js";

const wanted = [1, 2, 3].map((n) => ({
  id: `track-${n}`,
  trackNumber: n,
  discNumber: 1,
  title: `Unique title ${n}`,
  durationSeconds: null,
}));
const candidate = (names: string[]): PeerCandidate => ({
  id: "fixture",
  username: "fixture",
  online: true,
  hasFreeUploadSlot: true,
  uploadSpeed: 100,
  queueLength: 0,
  folder: "/fixture",
  observedAt: new Date().toISOString(),
  totalSizeBytes: names.length,
  audioFileCount: names.length,
  files: names.map((filename) => ({
    filename,
    extension: filename.split(".").at(-1)!,
    sizeBytes: 1,
  })),
});

it("one peer file cannot satisfy three separate wanted tracks", () => {
  const c = candidate(["01-02-03.flac"]);
  expect(evaluateAlbumCompleteness(c, wanted).matchedTracks).toBe(1);
  expect(
    rankSoulseekCandidates([c], wanted, { requireComplete: true, minFormatTier: "lossless" }).winner
  ).toBeNull();
});

it("a mixed lossy/lossless set does not satisfy a lossless-only policy", () => {
  const c = candidate(["01.flac", "02.mp3", "03.mp3"]);
  expect(candidateFormatTier(c)).toBe("lossy");
  expect(
    rankSoulseekCandidates([c], wanted, { requireComplete: true, minFormatTier: "lossless" }).winner
  ).toBeNull();
});

it("repeated peer file entries are not independent tracks", () => {
  const c = candidate(["01-02-03.flac", "01-02-03.flac", "01-02-03.flac"]);
  expect(evaluateAlbumCompleteness(c, wanted).matchedTracks).toBe(1);
});

it("slash aliases of one peer file are not separate evidence", () => {
  const c = candidate(["disc\\01-02-03.flac", "disc/01-02-03.flac"]);
  expect(evaluateAlbumCompleteness(c, wanted).matchedTracks).toBe(1);
});

it("reassigns ambiguous matches so valid completeness does not depend on input order", () => {
  for (const names of [
    ["01-02.flac", "01.flac", "03.flac"],
    ["03.flac", "01.flac", "01-02.flac"],
  ]) {
    for (const tracks of [wanted, [...wanted].reverse()]) {
      expect(evaluateAlbumCompleteness(candidate(names), tracks)).toMatchObject({
        complete: true,
        matchedTracks: 3,
        extraAudioFiles: 0,
        missingTracks: [],
      });
    }
  }
});

it("still accepts a complete mixed set under an explicitly lossy policy", () => {
  const c = candidate(["01 Unique title 1.flac", "02 Unique title 2.mp3", "03 Unique title 3.mp3"]);
  expect(
    rankSoulseekCandidates([c], wanted, { requireComplete: true, minFormatTier: "lossy" }).winner
      ?.candidate.id
  ).toBe(c.id);
});

it("non-audio companions do not lower a complete lossless set", () => {
  const c = candidate(["01.flac", "02.flac", "03.flac", "cover.jpg", "info.txt"]);
  expect(candidateFormatTier(c)).toBe("lossless");
  expect(evaluateAlbumCompleteness(c, wanted)).toMatchObject({
    complete: true,
    matchedTracks: 3,
    extraAudioFiles: 0,
  });
});

it("duplicate wanted identities cannot fabricate a complete album", () => {
  const c = candidate(["01.flac", "02.flac"]);
  expect(
    evaluateAlbumCompleteness(c, [wanted[0]!, { ...wanted[1]!, id: wanted[0]!.id }]).complete
  ).toBe(false);
});

const multidisc = [
  { ...wanted[0]!, id: "disc-1", title: "Opening", discNumber: 1 },
  { ...wanted[0]!, id: "disc-2", title: "Closing", discNumber: 2 },
];

it.each(["CD1", "Disc 01", "Disk 1"])(
  "%s files cannot also fulfill another disc with the same track number",
  (folder) => {
    const c = candidate([`${folder}/01 Opening.flac`, `${folder}/01 Closing.flac`]);
    expect(evaluateAlbumCompleteness(c, multidisc)).toMatchObject({
      matchedTracks: 1,
      complete: false,
      missingTracks: ["Closing"],
    });
    expect(
      rankSoulseekCandidates([c], multidisc, {
        requireComplete: true,
        minFormatTier: "lossless",
      }).winner
    ).toBeNull();
  }
);

it("flat number-only duplicates cannot fabricate multidisc completeness", () => {
  expect(
    evaluateAlbumCompleteness(candidate(["01.flac", "01 alternate.flac"]), multidisc)
  ).toMatchObject({ matchedTracks: 0, complete: false });
});

it.each(
  [
    ["CD1/01.flac", "CD2/01.flac"],
    ["Disc 01\\01.flac", "Disk 2\\01.flac"],
    ["CD1 - 01.flac", "Disc 2 - 01.flac"],
    ["01 Opening.flac", "01 Closing.flac"],
  ].map((names) => ({ names }))
)("accepts independently evidenced multidisc tracks: $names", ({ names }) => {
  expect(evaluateAlbumCompleteness(candidate(names), multidisc)).toMatchObject({
    matchedTracks: 2,
    complete: true,
    extraAudioFiles: 0,
  });
});

it("explicit wrong-disc evidence rejects even a matching title in a one-track search", () => {
  const c = candidate(["CD1/01 Closing.flac"]);
  expect(
    rankSoulseekCandidates([c], [multidisc[1]!], {
      requireComplete: false,
      minFormatTier: "lossless",
    }).winner
  ).toBeNull();
});

it("a later-disc number alone needs disc or unambiguous title evidence", () => {
  expect(evaluateAlbumCompleteness(candidate(["01.flac"]), [multidisc[1]!]).matchedTracks).toBe(0);
  expect(evaluateAlbumCompleteness(candidate(["Closing.flac"]), [multidisc[1]!]).complete).toBe(
    true
  );
});

it("conflicting explicit disc evidence is not resolved by the filename title", () => {
  expect(
    evaluateAlbumCompleteness(candidate(["CD1/Disc 2 - 01 Opening.flac"]), multidisc).matchedTracks
  ).toBe(0);
});

it("ordinary parent years and numbers are not disc evidence", () => {
  expect(
    evaluateAlbumCompleteness(candidate(["2024/02 collection/01 Opening.flac"]), [multidisc[0]!])
      .complete
  ).toBe(true);
});

it("a labeled disc prefix is not a track-number token", () => {
  const track = { ...multidisc[1]!, trackNumber: 2, title: "Not offered" };
  expect(evaluateAlbumCompleteness(candidate(["CD2 - 01.flac"]), [track]).matchedTracks).toBe(0);
});

it.each(
  [
    [multidisc[1]!],
    [{ ...multidisc[0]!, title: "Changed title" }, multidisc[1]!],
    [{ ...multidisc[0]!, discNumber: 2 }, multidisc[1]!],
  ].map((edition) => ({ edition }))
)("refuses wanted metadata absent from or changed in its edition", ({ edition }) => {
  expect(
    evaluateAlbumCompleteness(candidate(["Opening.flac"]), [multidisc[0]!], edition).complete
  ).toBe(false);
});

it("bounds full-edition context even when only one track is wanted", () => {
  const edition = Array.from({ length: 10_001 }, () => ({
    ...wanted[0]!,
    get title(): string {
      throw new Error("must not inspect oversized edition");
    },
  }));
  expect(
    evaluateAlbumCompleteness(candidate(["01.flac"]), [wanted[0]!], edition).reviewReason
  ).toContain("safe matching limits");
});

it("retains missing-track matching for a large supported edition", () => {
  const edition = Array.from({ length: 1001 }, (_, index) => ({
    ...wanted[0]!,
    id: `edition-${index}`,
    trackNumber: index + 1,
    title: `Track title ${index}`,
  }));
  const missing = edition[1000]!;
  expect(
    evaluateAlbumCompleteness(candidate(["1001 Track title 1000.flac"]), [missing], edition)
  ).toMatchObject({ matchedTracks: 1, complete: true });
});

it("a repeated title across discs cannot substitute for absent disc evidence", () => {
  const tracks = multidisc.map((track) => ({ ...track, title: "Opening" }));
  expect(
    evaluateAlbumCompleteness(candidate(["Opening.flac", "Opening alternate.flac"]), tracks)
      .matchedTracks
  ).toBe(0);
});

it("a filtered wanted set cannot turn an edition-wide ambiguous number into proof", () => {
  const c = candidate(["01.flac"]);
  expect(evaluateAlbumCompleteness(c, [multidisc[0]!], multidisc).matchedTracks).toBe(0);
  expect(
    evaluateAlbumCompleteness(candidate(["01 Opening.flac"]), [multidisc[0]!], multidisc).complete
  ).toBe(true);
});

it("a filtered wanted set cannot hide duplicate titles on an occupied disc", () => {
  const edition = multidisc.map((track) => ({ ...track, title: "Opening" }));
  expect(
    evaluateAlbumCompleteness(candidate(["Opening.flac"]), [edition[0]!], edition).matchedTracks
  ).toBe(0);
});

it("duplicate canonical disc/track positions fail closed even with distinct identities", () => {
  const tracks = [wanted[0]!, { ...wanted[0]!, id: "different", title: "Different" }];
  const result = rankSoulseekCandidates([candidate(["01.flac", "01 Different.flac"])], tracks, {
    requireComplete: false,
    minFormatTier: "lossless",
  });
  expect(result.winner).toBeNull();
  expect(result.evaluations[0]?.completeness.reviewReason).toMatch(/positions.*ambiguous/i);
});

it("excessive candidate evidence fails closed even when partial acquisition is allowed", () => {
  const c = candidate(Array.from({ length: 5001 }, (_, i) => `folder-${i}/01.flac`));
  const result = rankSoulseekCandidates([c], wanted, {
    requireComplete: false,
    minFormatTier: "lossy",
  });
  expect(result.winner).toBeNull();
  expect(result.evaluations[0]?.rejections).toContain(
    "Candidate track evidence exceeds safe matching limits; review the album before acquisition"
  );
});

it("rejects excessive raw duplicate files before inspecting or normalizing them", () => {
  const c = candidate(["01.flac"]);
  const unreadable = {
    get filename(): string {
      throw new Error("must not inspect");
    },
    get extension(): string {
      throw new Error("must not scan formats");
    },
    sizeBytes: 1,
  };
  c.files = Array.from({ length: 5001 }, () => unreadable);
  const result = rankSoulseekCandidates([c], wanted, {
    requireComplete: false,
    minFormatTier: "lossy",
  });
  expect(result.winner).toBeNull();
  expect(result.evaluations[0]?.completeness.reviewReason).toContain("safe matching limits");
});

it("rejects excessive filenames even on non-audio entries", () => {
  const c = candidate(["01.flac", `${"x".repeat(4097)}.txt`]);
  expect(evaluateAlbumCompleteness(c, wanted).reviewReason).toContain("safe matching limits");
});

it("agrees with exhaustive distinct-file assignment for every three-by-three candidate graph", () => {
  for (let mask = 0; mask < 512; mask++) {
    const edges = wanted.map((_, track) =>
      [0, 1, 2].filter((file) => mask & (1 << (track * 3 + file)))
    );
    const maximum = (track: number, used: Set<number>): number => {
      if (track === 3) return 0;
      return Math.max(
        maximum(track + 1, used),
        ...edges[track]!.filter((file) => !used.has(file)).map(
          (file) => 1 + maximum(track + 1, new Set([...used, file]))
        )
      );
    };
    const c = candidate(
      [0, 1, 2].map(
        (file) =>
          `${wanted.flatMap((_, track) => (edges[track]!.includes(file) ? [track + 1] : [])).join("-")}-${String.fromCharCode(97 + file)}.flac`
      )
    );
    expect(evaluateAlbumCompleteness(c, wanted).matchedTracks, `graph ${mask}`).toBe(
      maximum(0, new Set())
    );
  }
});

it("does not select numbered wrong-artist albums even when every advertised duration coincides", () => {
  const c = candidate([
    "Wrong Artist/Wrong Album/01.flac",
    "Wrong Artist/Wrong Album/02.flac",
    "Wrong Artist/Wrong Album/03.flac",
  ]);
  c.files = c.files.map((file) => ({ ...file, lengthSeconds: 180 }));
  const result = rankSoulseekCandidates(
    [c],
    wanted.map((track) => ({ ...track, durationSeconds: 180 })),
    { requireComplete: true, minFormatTier: "lossless" },
    undefined,
    undefined,
    { artist: "Canonical Artist", title: "Canonical Album" }
  );
  expect(result.winner).toBeNull();
  expect(result.evaluations[0]?.identityEvidence).toMatchObject({
    verified: false,
    canonicalTitleHits: 0,
  });
  expect(result.evaluations[0]?.rejections.join(" ")).toContain("album identity unverified");
});

it("uses bound artist/album paths for number-only coverage and title majority for a full folder during partial acquisition", () => {
  const numbered = candidate([
    "Artist/Album/01.flac",
    "Artist/Album/02.flac",
    "Artist/Album/03.flac",
  ]);
  expect(
    rankSoulseekCandidates(
      [numbered],
      wanted,
      { requireComplete: true, minFormatTier: "lossless" },
      undefined,
      wanted,
      { artist: "Artist", title: "Album" }
    ).winner?.identityEvidence.basis
  ).toBe("artist_album_path");
  const full = candidate(["01 Unique title 1.flac", "02 Unique title 2.flac", "03.flac"]);
  const partial = rankSoulseekCandidates(
    [full],
    [wanted[2]!],
    { requireComplete: true, minFormatTier: "lossless" },
    undefined,
    wanted,
    { artist: "Artist", title: "Album" }
  );
  expect(partial.winner?.identityEvidence).toMatchObject({
    basis: "canonical_title_majority",
    canonicalTitleHits: 2,
    offeredAudioFiles: 3,
  });
  const single = candidate(["Artist/03 Unique title 3.flac"]);
  expect(
    rankSoulseekCandidates(
      [single],
      [wanted[2]!],
      { requireComplete: true, minFormatTier: "lossless" },
      undefined,
      wanted,
      { artist: "Artist", title: "Album" }
    ).winner?.identityEvidence.basis
  ).toBe("artist_track_path");
  expect(
    rankSoulseekCandidates(
      [candidate(["03 Unique title 3.flac"])],
      [wanted[2]!],
      { requireComplete: true, minFormatTier: "lossless" },
      undefined,
      wanted,
      { artist: "Artist", title: "Album" }
    ).winner?.identityEvidence.basis
  ).toBe("canonical_title_majority");
});

it("retains non-Latin and canonically equivalent Unicode title and artist evidence", () => {
  const tracks = [
    {
      id: "jp1",
      discNumber: 1,
      trackNumber: 1,
      title: "\u6771\u4eac\u306e\u591c",
      durationSeconds: null,
    },
    {
      id: "jp2",
      discNumber: 1,
      trackNumber: 2,
      title: "\u661f\u306e\u6b4c",
      durationSeconds: null,
    },
  ];
  const c = candidate(["01 \u6771\u4eac\u306e\u591c.flac", "02 \u661f\u306e\u6b4c.flac"]);
  expect(
    rankSoulseekCandidates([c], tracks, { requireComplete: true, minFormatTier: "lossless" }).winner
      ?.completeness.matchedTracks
  ).toBe(2);
  const latin = [{ ...tracks[0]!, title: "Caf\u00e9" }];
  expect(
    rankSoulseekCandidates([candidate(["01 Cafe\u0301.flac"])], latin, {
      requireComplete: true,
      minFormatTier: "lossless",
    }).winner
  ).not.toBeNull();
});
