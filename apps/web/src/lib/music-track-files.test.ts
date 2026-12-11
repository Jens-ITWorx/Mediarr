import { expect, it } from "vitest";
import {
  compareMusicTags,
  parseMusicTrackFiles,
  parseMusicTrackFileAck,
  parseMusicTitleCopyPreview,
  assertMusicTitleCopyUnchanged,
  parseMusicTitleCopyAck,
  parseMusicTrackFileJob,
  isRecordedFlac,
  isRecordedMp3,
  musicRecordedQualityLabel,
  parseMusicTitleCopyRetirementPreview,
  assertMusicTitleCopyRetirementUnchanged,
} from "./music-track-files.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const target = { albumId: id(1), editionId: id(2), trackId: id(3) };
const value = () => ({
  ...target,
  catalog: {
    artist: "Artist",
    album: "Album",
    title: "Track",
    date: "2020",
    discNumber: 1,
    trackNumber: 2,
  },
  files: [
    {
      id: id(4),
      fileName: "Track.flac",
      sizeBytes: 1,
      missing: false,
      revision: "a".repeat(64),
      inspection: null,
      evidenceStatus: "unavailable",
      access: { canAnalyze: true, reason: null },
    },
  ],
  page: { offset: 0, limit: 25, total: 1, hasMore: false, sort: "default" },
});
it("binds interrupted-copy retirement to current scope, ledger revision and original inventory", () => {
  const snapshot = parseMusicTrackFiles(value(), target);
  const derivationId = `flac-title-${"c".repeat(64)}`;
  snapshot.files[0]!.titleCopy = {
    role: "original",
    originalFileId: id(4),
    derivationId,
    status: "needs_review",
    canRecover: false,
    canRetire: true,
    revision: 3,
  };
  const scope = { ...target, fileId: id(4), derivationId, expectedRevision: "a".repeat(64) };
  const preview = {
    ...scope,
    revision: 3,
    status: "ready",
    reason: null,
    token: "b".repeat(64),
    originalFileName: "Track.flac",
    originalRetained: true,
    retainsWorkingCopy: true,
    workingCopyFileName: "working.flac",
  };
  const parsed = parseMusicTitleCopyRetirementPreview(preview, scope, snapshot);
  expect(() => assertMusicTitleCopyRetirementUnchanged(parsed, { ...parsed })).not.toThrow();
  for (const invalid of [
    { albumId: id(9) },
    { editionId: id(9) },
    { trackId: id(9) },
    { fileId: id(9) },
    { derivationId: `flac-title-${"d".repeat(64)}` },
    { revision: 4 },
    { expectedRevision: "b".repeat(64) },
    { originalFileName: "other.flac" },
    { originalRetained: false },
    { workingCopyFileName: "/private/file.flac" },
    { retainsWorkingCopy: false },
    { token: null },
  ])
    expect(() =>
      parseMusicTitleCopyRetirementPreview({ ...preview, ...invalid }, scope, snapshot)
    ).toThrow();
  for (const changed of [
    { revision: 4 },
    { token: "d".repeat(64) },
    { retainsWorkingCopy: false, workingCopyFileName: null },
  ])
    expect(() =>
      assertMusicTitleCopyRetirementUnchanged(parsed, { ...parsed, ...changed })
    ).toThrow();
  expect(() =>
    parseMusicTitleCopyRetirementPreview(preview, scope, {
      ...snapshot,
      files: [{ ...snapshot.files[0]!, missing: true }],
    })
  ).toThrow();
  expect(() =>
    parseMusicTitleCopyRetirementPreview(preview, scope, {
      ...snapshot,
      files: [
        {
          ...snapshot.files[0]!,
          titleCopy: { ...snapshot.files[0]!.titleCopy!, canRetire: false },
        },
      ],
    })
  ).toThrow();
});
it("binds the whole files read to the exact edition/track and rejects incoherent pages", () => {
  expect(parseMusicTrackFiles(value(), target).files).toHaveLength(1);
  for (const invalid of [
    { ...value(), editionId: id(9) },
    { ...value(), files: [...value().files, ...value().files] },
    { ...value(), page: { ...value().page, hasMore: true } },
    { ...value(), files: [{ ...value().files[0]!, fileName: "/private/Track.flac" }] },
    { ...value(), files: [{ ...value().files[0]!, evidenceStatus: "recorded" }] },
  ])
    expect(() => parseMusicTrackFiles(invalid, target)).toThrow();
});
it("binds reads to the requested offset, limit and global order", () => {
  const expected = { offset: 25, limit: 25, sort: "size-desc" as const };
  const response = {
    ...value(),
    page: { ...expected, total: 26, hasMore: false },
  };
  expect(parseMusicTrackFiles(response, target, expected).files).toHaveLength(1);
  for (const page of [
    { ...response.page, offset: 0, hasMore: true },
    { ...response.page, limit: 100 },
    { ...response.page, sort: "size-asc" },
    { ...response.page, sort: "default" },
  ])
    expect(() => parseMusicTrackFiles({ ...response, page }, target, expected)).toThrow(
      "Unverified track files response"
    );
  expect(() => parseMusicTrackFiles({ ...response, editionId: id(9) }, target, expected)).toThrow(
    "Unverified track files response"
  );
});
it("requires a known server order even without a requested page", () => {
  for (const sort of [undefined, "asc", "size", "SIZE-DESC"])
    expect(() =>
      parseMusicTrackFiles({ ...value(), page: { ...value().page, sort } }, target)
    ).toThrow();
  for (const sort of ["default", "size-asc", "size-desc"])
    expect(
      parseMusicTrackFiles({ ...value(), page: { ...value().page, sort } }, target).page.sort
    ).toBe(sort);
});
it("validates acknowledgements against all four requested IDs", () => {
  const ack = { ...target, fileId: id(4), jobId: id(5), status: "queued", disposition: "queued" };
  expect(parseMusicTrackFileAck(ack, { ...target, fileId: id(4) }).jobId).toBe(id(5));
  expect(() =>
    parseMusicTrackFileAck({ ...ack, fileId: id(8) }, { ...target, fileId: id(4) })
  ).toThrow();
});
it("compares explicit values while retaining missing tags and catalog dates honestly", () => {
  const rows = compareMusicTags(value().catalog, {
    title: "Wrong",
    artist: null,
    albumArtist: "Artist",
    album: "Album",
    date: "2020-04-01",
    discNumber: 1,
    trackNumber: 2,
    trackTotal: 9,
  });
  expect(rows.find((row) => row.label === "Title")?.status).toBe("different");
  expect(rows.find((row) => row.label === "Artist")?.status).toBe("unknown");
  expect(rows.find((row) => row.label === "Album artist")?.status).toBe("unknown");
  expect(rows.find((row) => row.label === "Date")?.status).toBe("limited_precision");
});

it("compares compilation performers against exact edition credits, not the library owner", () => {
  const credits = {
    status: "recorded" as const,
    release: [{ name: "Various Artists", joinphrase: "", artistMbid: null }],
    track: [
      { name: "Singer One", joinphrase: " & ", artistMbid: null },
      { name: "Guest Two", joinphrase: "", artistMbid: null },
    ],
  };
  const tags = {
    title: null,
    artist: "Singer One & Guest Two",
    albumArtist: "Various Artists",
    album: null,
    date: null,
    discNumber: null,
    trackNumber: null,
    trackTotal: null,
  };
  const catalog = { ...value().catalog, artist: "Library owner" };
  const rows = compareMusicTags(catalog, tags, undefined, credits);
  expect(rows.find((row) => row.label === "Artist")?.status).toBe("matched");
  expect(rows.find((row) => row.label === "Album artist")?.status).toBe("matched");
  for (const evidence of [undefined, { status: "invalid" as const, release: null, track: null }]) {
    expect(
      compareMusicTags(catalog, tags, undefined, evidence).find((row) => row.label === "Artist")
        ?.status
    ).toBe("unknown");
  }
});

it.each([
  ["2001", "2001", "matched"],
  ["2001", "2001-04", "limited_precision"],
  ["2001", "2001-04-07", "limited_precision"],
  ["2001", "2002-04-07", "different"],
  ["2001", "2001-not-a-date", "invalid"],
  ["2001", "2001-02-30", "invalid"],
  ["2000", "2000-02-29", "limited_precision"],
  ["1900", "1900-02-29", "invalid"],
])("retains honest DATE precision (%s/%s)", (expected, actual, status) => {
  const catalog = { ...value().catalog, date: expected! };
  const tags = {
    title: null,
    artist: null,
    albumArtist: null,
    album: null,
    date: actual!,
    discNumber: null,
    trackNumber: null,
    trackTotal: null,
  };
  expect(compareMusicTags(catalog, tags).find((row) => row.label === "Date")?.status).toBe(status);
});

const titleToken = "c".repeat(64);

it.each([
  ["2020-04-07", "matched"],
  ["2020-04-08", "different"],
  ["2020-05-07", "different"],
  ["2020-04", "limited_precision"],
  ["2020", "limited_precision"],
  ["2020-02-30", "invalid"],
  ["2020-not-a-date", "invalid"],
  [null, "unknown"],
])(
  "compares album first-release DATE separately without overriding the legacy year (%s)",
  (actual, status) => {
    const tags = {
      title: null,
      artist: null,
      albumArtist: null,
      album: null,
      date: actual,
      discNumber: null,
      trackNumber: null,
      trackTotal: null,
    };
    const rows = compareMusicTags(value().catalog, tags, "2020-04-07");
    expect(rows.find((row) => row.label === "Album first release date")).toMatchObject({
      expected: "2020-04-07",
      actual,
      status,
    });
    expect(rows.find((row) => row.label === "Date")?.expected).toBe("2020");
  }
);

it.each(["2020", "2020-04", "2020-04-07", null])(
  "parses optional readonly album-date precision %s",
  (date) => {
    const source = value();
    expect(parseMusicTrackFiles({ ...source, albumFirstReleaseDate: date }, target)).toEqual({
      ...source,
      albumFirstReleaseDate: date,
    });
  }
);

it.each(["2020-02-30", "2020-nope", "2021-04-07", "2020-04-07T00:00:00Z", 2020])(
  "refuses invalid or incoherent album-date projections %s",
  (date) => {
    expect(() =>
      parseMusicTrackFiles({ ...value(), albumFirstReleaseDate: date }, target)
    ).toThrow();
  }
);

it.each([
  ["flac", "wav", "lossless"],
  ["alac", "mov,mp4,m4a", "lossless"],
  ["mp3", "flac", "lossy"],
  ["pcm_mulaw", "wav", "lossy"],
  ["wavpack", "wv", "unknown"],
  ["wav", "wav", "unknown"],
])("labels recorded %s quality without trusting %s", (codec, container, expected) => {
  const snapshot = titleSnapshot();
  snapshot.files[0]!.inspection.technical.codec = codec!;
  snapshot.files[0]!.inspection.technical.container = container!;
  expect(musicRecordedQualityLabel(snapshot.files[0]!, true)).toBe(expected);
});

it("does not present cached or missing audio quality as recorded", () => {
  const file = parseMusicTrackFiles(titleSnapshot(), target).files[0]!;
  expect(musicRecordedQualityLabel(file, false)).toBe("unknown");
  expect(musicRecordedQualityLabel({ ...file, missing: true }, true)).toBe("unknown");
  expect(musicRecordedQualityLabel({ ...file, inspection: null }, true)).toBe("unknown");
  for (const evidenceStatus of ["unavailable", "stale", "invalid"] as const)
    expect(musicRecordedQualityLabel({ ...file, evidenceStatus }, true)).toBe("unknown");
});

const titleSnapshot = () => ({
  ...value(),
  page: { ...value().page, sort: "default" as const },
  files: [
    {
      ...value().files[0]!,
      evidenceStatus: "recorded" as const,
      inspection: {
        version: 1 as const,
        observedAt: "2026-10-10T10:00:00.000Z",
        technical: {
          container: "flac",
          codec: "flac",
          durationSeconds: 10,
          bitrate: 800000,
          sampleRate: 96000,
          channels: 2,
          bitsPerSample: 24,
        },
        tags: {
          title: "Old title",
          artist: null,
          albumArtist: null,
          album: null,
          date: null,
          discNumber: null,
          trackNumber: null,
          trackTotal: null,
        },
      },
    },
  ],
});
const titlePreview = () => ({
  ...target,
  fileId: id(4),
  status: "ready" as const,
  reason: null,
  expectedRevision: "a".repeat(64),
  token: titleToken,
  derivationId: `flac-title-${titleToken}`,
  originalFileName: "Track.flac",
  proposedFileName: "Track-title-copy.flac",
  currentTitle: "Old title",
  proposedTitle: "Track",
  sizeBytes: 1,
  additionalBytes: 1,
  originalRetained: true as const,
  audio: { sampleRate: 96000, channels: 2, bitsPerSample: 24 },
});
const titleTarget = { ...target, fileId: id(4), expectedRevision: "a".repeat(64) };
it("binds strict title-copy reviews to scope, original row, revision, catalog and recorded audio", () => {
  expect(parseMusicTitleCopyPreview(titlePreview(), titleTarget, titleSnapshot()).token).toBe(
    titleToken
  );
  for (const field of ["albumId", "editionId", "trackId", "fileId"])
    expect(() =>
      parseMusicTitleCopyPreview(
        { ...titlePreview(), [field]: id(9) },
        titleTarget,
        titleSnapshot()
      )
    ).toThrow();
  for (const invalid of [
    { expectedRevision: "b".repeat(64) },
    { token: "d".repeat(64) },
    { derivationId: `flac-title-${"d".repeat(64)}` },
    { originalRetained: false },
    { originalFileName: "Other.flac" },
    { proposedFileName: "Track.flac" },
    { proposedFileName: "../private.flac" },
    { currentTitle: "Changed" },
    { proposedTitle: "Changed" },
    { sizeBytes: 2, additionalBytes: 2 },
    { additionalBytes: 0 },
    { audio: { sampleRate: 48000, channels: 2, bitsPerSample: 24 } },
    { undocumented: true },
  ])
    expect(() =>
      parseMusicTitleCopyPreview({ ...titlePreview(), ...invalid }, titleTarget, titleSnapshot())
    ).toThrow();
  for (const file of [
    { ...titleSnapshot().files[0]!, revision: "b".repeat(64) },
    { ...titleSnapshot().files[0]!, missing: true },
    { ...titleSnapshot().files[0]!, evidenceStatus: "stale" as const },
    { ...titleSnapshot().files[0]!, inspection: null },
  ])
    expect(() =>
      parseMusicTitleCopyPreview(titlePreview(), titleTarget, { ...titleSnapshot(), files: [file] })
    ).toThrow();
  expect(() =>
    parseMusicTitleCopyPreview(titlePreview(), titleTarget, {
      ...titleSnapshot(),
      editionId: id(9),
    })
  ).toThrow();
  expect(() =>
    parseMusicTitleCopyPreview(titlePreview(), titleTarget, { ...titleSnapshot(), files: [] })
  ).toThrow();
});
it("shows unknown held reasons as non-authorizing evidence and rejects unknown response shapes", () => {
  const held = {
    ...titlePreview(),
    status: "held",
    reason: "A new server readiness gate is held",
    token: null,
    derivationId: null,
    proposedTitle: null,
    proposedFileName: null,
    audio: null,
  };
  const parsed = parseMusicTitleCopyPreview(held, titleTarget, titleSnapshot());
  expect(parsed.reason).toBe(held.reason);
  expect(() => assertMusicTitleCopyUnchanged(parsed, parsed)).toThrow();
  for (const invalid of [
    { status: "unknown" },
    { reason: null },
    { token: titleToken },
    { privatePath: "/media/private" },
  ])
    expect(() =>
      parseMusicTitleCopyPreview({ ...held, ...invalid }, titleTarget, titleSnapshot())
    ).toThrow();
});
it("refuses regenerated tokens and every change to an already reviewed proposal", () => {
  const reviewed = parseMusicTitleCopyPreview(titlePreview(), titleTarget, titleSnapshot());
  expect(() =>
    assertMusicTitleCopyUnchanged(reviewed, { ...reviewed, audio: { ...reviewed.audio! } })
  ).not.toThrow();
  for (const changed of [
    { token: "d".repeat(64), derivationId: `flac-title-${"d".repeat(64)}` },
    { expectedRevision: "b".repeat(64) },
    { editionId: id(9) },
    { fileId: id(9) },
    { currentTitle: "Drift" },
    { proposedTitle: "Drift" },
    { proposedFileName: "Different.flac" },
    { originalFileName: "Different.flac" },
    { sizeBytes: 2, additionalBytes: 2 },
    { audio: { ...reviewed.audio!, bitsPerSample: 16 } },
    { status: "held" as const, reason: "Held now", token: null, derivationId: null },
  ])
    expect(() => assertMusicTitleCopyUnchanged(reviewed, { ...reviewed, ...changed })).toThrow(
      "review changed"
    );
});
it("binds tag-copy mode and all four values to the current inventory, catalog and acknowledgement", () => {
  const snapshot = titleSnapshot();
  const keys = ["title", "album", "discNumber", "trackNumber"] as const;
  const preview = {
    ...titlePreview(),
    mode: "tags" as const,
    tags: {
      current: Object.fromEntries(
        keys.map((key) => [key, snapshot.files[0]!.inspection.tags[key]])
      ),
      proposed: Object.fromEntries(keys.map((key) => [key, snapshot.catalog[key]])),
    },
  };
  const scope = { ...titleTarget, mode: "tags" as const };
  const reviewed = parseMusicTitleCopyPreview(preview, scope, snapshot);
  expect(() => parseMusicTitleCopyPreview(preview, titleTarget, snapshot)).toThrow();
  expect(() =>
    parseMusicTitleCopyPreview({ ...preview, mode: undefined }, scope, snapshot)
  ).toThrow();
  for (const key of keys) {
    const drift = {
      ...preview,
      tags: {
        ...preview.tags,
        proposed: { ...preview.tags.proposed, [key]: key.endsWith("Number") ? 8 : "Unreviewed" },
      },
    };
    expect(() => parseMusicTitleCopyPreview(drift, scope, snapshot)).toThrow();
  }
  expect(() =>
    assertMusicTitleCopyUnchanged(reviewed, {
      ...reviewed,
      tags: { ...reviewed.tags!, proposed: { ...reviewed.tags!.proposed, album: "Changed" } },
    })
  ).toThrow();
  const ack = {
    ...target,
    fileId: id(4),
    derivationId: reviewed.derivationId,
    jobId: id(5),
    status: "queued",
    disposition: "queued",
    mode: "tags",
  };
  const ackScope = {
    ...target,
    fileId: id(4),
    derivationId: reviewed.derivationId!,
    mode: "tags" as const,
  };
  expect(parseMusicTitleCopyAck(ack, ackScope).mode).toBe("tags");
  expect(() => parseMusicTitleCopyAck({ ...ack, mode: undefined }, ackScope)).toThrow();
});
it("binds title-copy acknowledgement to the reviewed derivation and all target IDs", () => {
  const ack = {
    ...target,
    fileId: id(4),
    derivationId: `flac-title-${titleToken}`,
    jobId: id(5),
    status: "queued",
    disposition: "queued",
  };
  const scope = { ...target, fileId: id(4), derivationId: ack.derivationId };
  expect(parseMusicTitleCopyAck(ack, scope).jobId).toBe(id(5));
  for (const field of ["albumId", "editionId", "trackId", "fileId"])
    expect(() => parseMusicTitleCopyAck({ ...ack, [field]: id(9) }, scope)).toThrow();
  expect(() =>
    parseMusicTitleCopyAck({ ...ack, derivationId: `flac-title-${"d".repeat(64)}` }, scope)
  ).toThrow();
});
it("binds MP3 review, nullable precision and acknowledgement to the exact MP3 mode", () => {
  const source = titleSnapshot();
  const snapshot = {
    ...source,
    files: [
      {
        ...source.files[0]!,
        fileName: "Track.mp3",
        inspection: {
          ...source.files[0]!.inspection,
          technical: {
            ...source.files[0]!.inspection.technical,
            codec: "mp3",
            container: "mp3",
            bitsPerSample: null,
          },
        },
      },
    ],
  };
  const keys = ["title", "album", "discNumber", "trackNumber"] as const;
  const preview = {
    ...titlePreview(),
    mode: "mp3-tags" as const,
    originalFileName: "Track.mp3",
    proposedFileName: "Copy.mp3",
    audio: { sampleRate: 96000, channels: 2, bitsPerSample: null },
    tags: {
      current: Object.fromEntries(
        keys.map((key) => [key, snapshot.files[0]!.inspection.tags[key]])
      ),
      proposed: Object.fromEntries(keys.map((key) => [key, snapshot.catalog[key]])),
    },
  };
  const scope = { ...titleTarget, mode: "mp3-tags" as const };
  const reviewed = parseMusicTitleCopyPreview(preview, scope, snapshot);
  expect(isRecordedMp3(snapshot.files[0]!)).toBe(true);
  expect(isRecordedFlac(snapshot.files[0]!)).toBe(false);
  expect(() => parseMusicTitleCopyPreview(preview, { ...scope, mode: "tags" }, snapshot)).toThrow();
  expect(() => parseMusicTitleCopyPreview(preview, scope, source)).toThrow();
  expect(() => assertMusicTitleCopyUnchanged(reviewed, { ...reviewed, mode: "tags" })).toThrow();
  const ackScope = {
    ...target,
    fileId: id(4),
    derivationId: reviewed.derivationId!,
    mode: "mp3-tags" as const,
  };
  const ack = { ...ackScope, jobId: id(5), status: "queued", disposition: "queued" };
  expect(parseMusicTitleCopyAck(ack, ackScope).mode).toBe("mp3-tags");
  expect(() => parseMusicTitleCopyAck({ ...ack, mode: "tags" }, ackScope)).toThrow();
  expect(() => parseMusicTitleCopyAck({ ...ack, mode: undefined }, ackScope)).toThrow();
});

it("binds the optional TPE2 write to exact inspected and MusicBrainz release credits, not the library owner", () => {
  const source = titleSnapshot();
  const snapshot = parseMusicTrackFiles({ ...source, files: [{ ...source.files[0]!, fileName: "Track.mp3", inspection: { ...source.files[0]!.inspection, technical: { ...source.files[0]!.inspection.technical, codec: "mp3", container: "mp3", bitsPerSample: null } } }] }, target);
  const file = snapshot.files[0]!;
  file.musicBrainzTags = { status: "recorded", reason: null, releaseMbid: id(8), recordingMbid: id(9), fields: [
    { field: "title", current: "Old title", expected: "Track", status: "different", managed: true, writable: true },
    { field: "trackNumber", current: null, expected: "2", status: "different", managed: true, writable: true },
    { field: "albumArtist", current: null, expected: "Various Artists", status: "different", managed: true, writable: true },
  ] };
  const keys = ["title", "album", "discNumber", "trackNumber"] as const;
  const preview = { ...titlePreview(), mode: "mp3-tags", originalFileName: "Track.mp3", proposedFileName: "Copy.mp3", audio: { sampleRate: 96000, channels: 2, bitsPerSample: null }, tags: { current: { ...Object.fromEntries(keys.map(key => [key, file.inspection!.tags[key]])), albumArtist: null }, proposed: { ...Object.fromEntries(keys.map(key => [key, snapshot.catalog[key]])), albumArtist: "Various Artists" } } };
  const scope = { ...titleTarget, mode: "mp3-tags" as const };
  expect(parseMusicTitleCopyPreview(preview, scope, snapshot).tags?.proposed.albumArtist).toBe("Various Artists");
  expect(() => parseMusicTitleCopyPreview({ ...preview, tags: { ...preview.tags, proposed: { ...preview.tags.proposed, albumArtist: snapshot.catalog.artist } } }, scope, snapshot)).toThrow();
  const missing = structuredClone(snapshot); delete missing.files[0]!.musicBrainzTags;
  expect(() => parseMusicTitleCopyPreview(preview, scope, missing)).toThrow();
  expect(() => parseMusicTitleCopyPreview({ ...preview, tags: { ...preview.tags, current: Object.fromEntries(keys.map(key => [key, file.inspection!.tags[key]])) } }, scope, snapshot)).toThrow();
});
it("fences copy jobs by accepted ID, job type and album resource", () => {
  const job = {
    id: id(5),
    type: "music.title-copy",
    status: "running",
    priority: 1,
    resourceRef: `album:${target.albumId}`,
    attempt: 1,
    maxAttempts: 1,
    queuedAt: "2026-10-10T10:00:00Z",
    startedAt: null,
    finishedAt: null,
    progressCurrent: null,
    progressTotal: null,
    progressUnit: null,
    phase: null,
    error: null,
    parentJobId: null,
    correlationId: "fixture",
  };
  const scope = { ...target, jobId: id(5), type: "music.title-copy" as const };
  expect(parseMusicTrackFileJob(job, scope).status).toBe("running");
  expect(
    parseMusicTrackFileJob(
      { ...job, type: "music.title-copy-recover" },
      { ...scope, type: "music.title-copy-recover" }
    ).status
  ).toBe("running");
  expect(() =>
    parseMusicTrackFileJob({ ...job, type: "music.title-copy-recover" }, scope)
  ).toThrow();
  for (const drift of [
    { id: id(9) },
    { type: "music.audio-analyze" },
    { resourceRef: `album:${id(9)}` },
  ])
    expect(() => parseMusicTrackFileJob({ ...job, ...drift }, scope)).toThrow();
  expect(isRecordedFlac(titleSnapshot().files[0]!)).toBe(true);
  expect(isRecordedFlac({ ...titleSnapshot().files[0]!, evidenceStatus: "stale" })).toBe(false);
  expect(
    isRecordedFlac({
      ...titleSnapshot().files[0]!,
      inspection: {
        ...titleSnapshot().files[0]!.inspection,
        technical: { ...titleSnapshot().files[0]!.inspection.technical, codec: "mp3" },
      },
    })
  ).toBe(false);
});
