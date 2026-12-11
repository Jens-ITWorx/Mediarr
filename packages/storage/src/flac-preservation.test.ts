import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readFlacPreservation,
  planFlacTitleEdit,
  assertFlacTitlePreserved,
  planFlacTagEdit,
  assertFlacTagsPreserved,
  flacReviewedTagEntries,
  flacEditedTagFields,
  flacCommentValues,
} from "./flac-preservation.js";
import { lstatSourceIdentity } from "./fsops.js";

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof fs>();
  return { ...actual, open: vi.fn(actual.open) };
});

const digest = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const block = (type: number, bytes: Buffer, last = false) => {
  const header = Buffer.alloc(4);
  header[0] = type | (last ? 128 : 0);
  header.writeUIntBE(bytes.length, 1, 3);
  return Buffer.concat([header, bytes]);
};
const little = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};
const comment = (entries: string[], vendor = "Synthetic vendor") => {
  const string = (value: string) => {
    const bytes = Buffer.from(value);
    return Buffer.concat([little(bytes.length), bytes]);
  };
  return Buffer.concat([string(vendor), little(entries.length), ...entries.map(string)]);
};
const streamInfo = (rate = 96000, channels = 2, bits = 24, samples = 288000) => {
  const bytes = Buffer.alloc(34);
  bytes.writeUInt16BE(4096, 0);
  bytes.writeUInt16BE(4096, 2);
  const packed =
    (BigInt(rate) << 44n) |
    (BigInt(channels - 1) << 41n) |
    (BigInt(bits - 1) << 36n) |
    BigInt(samples);
  bytes.writeBigUInt64BE(packed, 10);
  return bytes;
};
const audio = Buffer.from("Synthetic encoded-frame bytes; not a decoder fixture");
const titles = [
  "TITLE=Old title",
  "ARTIST=First",
  "ARTIST=Second",
  "LYRICS=Line one\nLine two",
  "title=Another old title",
];
const fixture = (
  entries = titles,
  extra: { payload?: Buffer; info?: Buffer; metadata?: Buffer[]; padding?: number } = {}
) =>
  Buffer.concat([
    Buffer.from("fLaC"),
    block(0, extra.info ?? streamInfo()),
    ...(extra.metadata ?? [
      block(2, Buffer.from("testAPPLICATION")),
      block(3, Buffer.alloc(18)),
      block(5, Buffer.alloc(396)),
      block(6, Buffer.from("synthetic picture block")),
    ]),
    block(4, comment(entries)),
    block(1, Buffer.alloc(extra.padding ?? 8192), true),
    extra.payload ?? audio,
  ]);

describe("descriptor-fenced FLAC preservation evidence", () => {
  let root: string;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(tmpdir(), "mediarr-flac-evidence-"));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });
  const file = async (name: string, bytes: Buffer) => {
    const target = path.join(root, name);
    await fs.writeFile(target, bytes, { flag: "wx" });
    return target;
  };

  it("captures complete bytes, exact encoded payload and high-resolution facts without decoding", async () => {
    const bytes = fixture();
    const target = await file("original.flac", bytes);
    const result = await readFlacPreservation(target);
    expect(result.sha256).toBe(digest(bytes));
    expect(result.audio).toMatchObject({
      sha256: digest(audio),
      bytes: audio.length,
      sampleRate: 96000,
      channels: 2,
      bitsPerSample: 24,
      totalSamples: 288000,
    });
    expect(result.comments).toEqual({ vendor: "Synthetic vendor", entries: titles });
    expect(result.metadata.map((b) => b.type)).toEqual([0, 2, 3, 5, 6]);
    expect(result.padding).toEqual({ blocks: 1, bytes: 8192, lastBlockBytes: 8192 });
    expect(result.identity).toEqual(await lstatSourceIdentity(target));
  });

  it("accepts only the reviewed TITLE change while retaining duplicate artists and unrelated tags", async () => {
    const source = await readFlacPreservation(await file("original.flac", fixture()));
    const title = "Corrected \u00e9tude";
    const entries = [...titles.filter((v) => !/^title=/i.test(v)), `TITLE=${title}`];
    const derived = await readFlacPreservation(
      await file("copy.flac", fixture(entries, { padding: 8200 }))
    );
    expect(() => assertFlacTitlePreserved(source, derived, title)).not.toThrow();
    const plan = planFlacTitleEdit(source, title);
    expect(plan.title).toBe(title);
    expect(plan.metadataDeltaBytes).toBe(
      4 +
        Buffer.byteLength(`TITLE=${title}`) -
        titles
          .filter((v) => /^title=/i.test(v))
          .reduce((sum, v) => sum + 4 + Buffer.byteLength(v), 0)
    );
  });

  it("edits the four reviewed tags without losing duplicate artists, precise dates or totals", async () => {
    const entries = [
      ...titles,
      "ALBUM=Wrong",
      "album=Duplicate",
      "DISCNUMBER=9/12",
      "TRACKNUMBER=99/120",
      "DATE=1999-11-21",
      "TRACKTOTAL=120",
      "ALBUMARTIST=First",
      "ALBUMARTIST=Second",
    ];
    const tags = { title: "Corrected", album: "Correct album", discNumber: 2, trackNumber: 3 };
    const source = await readFlacPreservation(await file("original.flac", fixture(entries)));
    const retained = entries.filter(
      (entry) => !/^(TITLE|ALBUM|DISCNUMBER|TRACKNUMBER)=/i.test(entry)
    );
    const expected = [
      ...retained,
      "TITLE=Corrected",
      "ALBUM=Correct album",
      "DISCNUMBER=2/12",
      "TRACKNUMBER=3/120",
    ];
    const plan = planFlacTagEdit(source, tags);
    expect(plan.tags).toEqual(tags);
    const derived = await readFlacPreservation(await file("copy.flac", fixture(expected)));
    expect(() => assertFlacTagsPreserved(source, derived, tags)).not.toThrow();
    const lost = await readFlacPreservation(
      await file("lost.flac", fixture(expected.filter((entry) => entry !== "ARTIST=Second")))
    );
    expect(() => assertFlacTagsPreserved(source, lost, tags)).toThrow();
    const shortened = await readFlacPreservation(
      await file(
        "date.flac",
        fixture(expected.map((entry) => (entry === "DATE=1999-11-21" ? "DATE=1999" : entry)))
      )
    );
    expect(() => assertFlacTagsPreserved(source, shortened, tags)).toThrow();
    for (const invalid of [
      { ...tags, album: "bad\u0000album" },
      { ...tags, discNumber: 0 },
      { ...tags, trackNumber: 10001 },
      // Profile-managed extras are explicit (TODO 277); any other field stays unreviewable.
      { ...tags, rating: "5" },
      { ...tags, musicBrainzReleaseId: "not-an-mbid-000000000000000000000000" },
      { ...tags, artist: "bad\u0007artist" },
    ])
      expect(() => planFlacTagEdit(source, invalid)).toThrow();
    const ambiguous = await readFlacPreservation(
      await file("ambiguous.flac", fixture([...entries, "tracknumber=99/119"]))
    );
    expect(() => planFlacTagEdit(ambiguous, tags)).toThrow();
  });

  it("writes only explicitly reviewed profile extras and retains ReplayGain and unknown comments", async () => {
    const entries = [
      ...titles,
      "ALBUM=Album",
      "DISCNUMBER=1",
      "TRACKNUMBER=1",
      "ALBUM ARTIST=Old spaced",
      "ALBUMARTIST=Old",
      "REPLAYGAIN_TRACK_GAIN=-6.5 dB",
      "REPLAYGAIN_ALBUM_PEAK=0.98",
      "RATING=5",
    ];
    const source = await readFlacPreservation(await file("profile.flac", fixture(entries)));
    const releaseId = "11111111-2222-4333-8444-555555555555";
    const tags = {
      title: "Title",
      album: "Album",
      discNumber: 1,
      trackNumber: 1,
      albumArtist: "Canonical",
      musicBrainzReleaseId: releaseId,
    };
    const replacements = flacReviewedTagEntries(tags, source);
    expect(replacements).toEqual([
      "TITLE=Title",
      "ALBUM=Album",
      "DISCNUMBER=1",
      "TRACKNUMBER=1",
      "ALBUMARTIST=Canonical",
      `MUSICBRAINZ_ALBUMID=${releaseId}`,
    ]);
    expect(flacEditedTagFields(replacements)).toEqual(
      expect.arrayContaining(["ALBUMARTIST", "ALBUM ARTIST", "ALBUM_ARTIST", "MUSICBRAINZ_ALBUMID"])
    );
    expect(flacCommentValues(source, "ALBUMARTIST")).toEqual(["Old spaced", "Old"]);
    const retained = entries.filter(
      (entry) => !/^(TITLE|ALBUM|DISCNUMBER|TRACKNUMBER|ALBUM ARTIST|ALBUMARTIST)=/i.test(entry)
    );
    expect(retained).toEqual(
      expect.arrayContaining(["REPLAYGAIN_TRACK_GAIN=-6.5 dB", "REPLAYGAIN_ALBUM_PEAK=0.98", "RATING=5"])
    );
    const derived = await readFlacPreservation(
      await file("profile-copy.flac", fixture([...retained, ...replacements]))
    );
    expect(() => assertFlacTagsPreserved(source, derived, tags)).not.toThrow();
    const lostGain = await readFlacPreservation(
      await file(
        "profile-lost.flac",
        fixture(
          [...retained, ...replacements].filter((entry) => !entry.startsWith("REPLAYGAIN_TRACK"))
        )
      )
    );
    expect(() => assertFlacTagsPreserved(source, lostGain, tags)).toThrow();
    // A partial retag re-renders nothing it does not set; an empty review is refused.
    expect(flacReviewedTagEntries({ albumArtist: "Canonical" }, source)).toEqual(["ALBUMARTIST=Canonical"]);
    expect(() => flacReviewedTagEntries({}, source)).toThrow();
    expect(() => flacReviewedTagEntries({ title: undefined }, source)).toThrow();
    // Unproposed extras are never written, so a core-only review leaves artists untouched.
    expect(
      flacReviewedTagEntries({ title: "Title", album: "Album", discNumber: 1, trackNumber: 1 }, source)
    ).toHaveLength(4);
  });

  it("corrects semantic number aliases without losing their totals or leaving conflicting old values", async () => {
    const entries = [...titles, "TRACK=1/12", "DISC=1/2", "TRACKTOTAL=12", "DATE=1999-11-21"];
    const tags = { title: "Corrected", album: "Album", discNumber: 2, trackNumber: 3 };
    const source = await readFlacPreservation(await file("original.flac", fixture(entries)));
    const replacements = ["TITLE=Corrected", "ALBUM=Album", "DISCNUMBER=2/2", "TRACKNUMBER=3/12"];
    expect(flacReviewedTagEntries(tags, source)).toEqual(replacements);
    const retained = entries.filter((entry) => !/^(TITLE|DISC|TRACK)=/i.test(entry));
    const derived = await readFlacPreservation(
      await file("copy.flac", fixture([...retained, ...replacements]))
    );
    expect(() => assertFlacTagsPreserved(source, derived, tags)).not.toThrow();
    const conflicting = await readFlacPreservation(
      await file("conflicting.flac", fixture([...entries, "TRACKNUMBER=1/13"]))
    );
    expect(() => planFlacTagEdit(conflicting, tags)).toThrow();
    for (const total of ["2", "11", "unknown"]) {
      const badTotal = await readFlacPreservation(
        await file(
          `total-${total}.flac`,
          fixture(
            entries.map((entry) => (entry === "TRACKTOTAL=12" ? `TRACKTOTAL=${total}` : entry))
          )
        )
      );
      expect(() => planFlacTagEdit(badTotal, tags)).toThrow();
    }
  });

  it.each([
    ["encoded payload", { payload: Buffer.from("different encoded bytes") }],
    ["sample rate", { info: streamInfo(16000) }],
    ["channel count", { info: streamInfo(96000, 1) }],
    ["bit depth", { info: streamInfo(96000, 2, 16) }],
    ["sample count", { info: streamInfo(96000, 2, 24, 287999) }],
    ["picture/seek/cue loss", { metadata: [] }],
  ])("refuses retained %s drift", async (_reason, changes) => {
    const source = await readFlacPreservation(await file("original.flac", fixture()));
    const derived = await readFlacPreservation(
      await file("copy.flac", fixture(["TITLE=Corrected"], changes))
    );
    expect(() => assertFlacTitlePreserved(source, derived, "Corrected")).toThrow();
  });

  it.each([
    ["missing duplicate artist", ["ARTIST=First", "LYRICS=Line one\nLine two", "TITLE=Corrected"]],
    ["unreviewed title", [...titles.filter((v) => !/^title=/i.test(v)), "TITLE=Unreviewed"]],
    [
      "extra title",
      [...titles.filter((v) => !/^title=/i.test(v)), "TITLE=Corrected", "title=Other"],
    ],
    [
      "unrelated tag",
      [...titles.filter((v) => !/^title=/i.test(v)), "RATING=5", "TITLE=Corrected"],
    ],
  ])("refuses %s", async (_reason, entries) => {
    const source = await readFlacPreservation(await file("original.flac", fixture()));
    const derived = await readFlacPreservation(await file("copy.flac", fixture(entries)));
    expect(() => assertFlacTitlePreserved(source, derived, "Corrected")).toThrow();
  });

  it.each([
    ["not native FLAC", Buffer.from("ID3not FLAC")],
    ["truncated metadata", fixture().subarray(0, 50)],
    ["missing payload", fixture().subarray(0, fixture().length - audio.length)],
    ["duplicate STREAMINFO", fixture(titles, { metadata: [block(0, streamInfo())] })],
    ["duplicate comments", fixture(titles, { metadata: [block(4, comment([]))] })],
    ["unknown block", fixture(titles, { metadata: [block(7, Buffer.from("unknown"))] })],
    [
      "excessive blocks",
      fixture(titles, {
        metadata: Array.from({ length: 128 }, () => block(2, Buffer.from("test"))),
      }),
    ],
    ["excessive metadata", fixture(titles, { padding: 8 * 1024 * 1024 })],
    ["excessive comment count", fixture(Array.from({ length: 1025 }, (_, i) => `X${i}=v`))],
    ["invalid field name", fixture(["invalid\u0000name=value"])],
    ["BOM field name", fixture(["\ufeffARTIST=Unexplained prefix"])],
    ["unknown audio timeline", fixture(titles, { info: streamInfo(0) })],
  ])("holds %s before returning any partial evidence", async (_reason, bytes) => {
    await expect(readFlacPreservation(await file("invalid.flac", bytes))).rejects.toThrow();
  });

  it("holds unsupported padding and invalid requested titles", async () => {
    const source = await readFlacPreservation(
      await file("no-space.flac", fixture([], { padding: 0 }))
    );
    expect(() => planFlacTitleEdit(source, "A".repeat(1000))).toThrow();
    for (const title of ["", "Bad\u0000title", "bad\ud800", "x".repeat(1001)])
      expect(() => planFlacTitleEdit(source, title)).toThrow();
  });

  it("holds title growth that exceeds the resulting comment count", async () => {
    const entries = Array.from({ length: 1024 }, (_, index) => `X${index}=value`);
    const source = await readFlacPreservation(await file("max-fields.flac", fixture(entries)));
    expect(() => planFlacTitleEdit(source, "Corrected")).toThrow();
  });

  it("holds title growth that exceeds the resulting comment byte limit", async () => {
    const entries = ["LYRICS=" + "x".repeat(1024 * 1024 - comment(["LYRICS="]).length)];
    expect(comment(entries).length).toBe(1024 * 1024);
    const source = await readFlacPreservation(await file("max-comment.flac", fixture(entries)));
    expect(() => planFlacTitleEdit(source, "Corrected")).toThrow();
  });

  it("reads RFC FLAC field names but holds names unsupported by the pinned Xiph writer", async () => {
    const supported = await readFlacPreservation(
      await file("supported.flac", fixture(["ARTIST}=value"]))
    );
    expect(() => planFlacTitleEdit(supported, "Corrected")).not.toThrow();
    const unsupported = await readFlacPreservation(
      await file("unsupported.flac", fixture(["ARTIST~=value"]))
    );
    expect(unsupported.comments?.entries).toEqual(["ARTIST~=value"]);
    expect(() => planFlacTitleEdit(unsupported, "Corrected")).toThrow();
  });

  it("rejects a reviewed-object mismatch and pre-cancellation before reading", async () => {
    const first = await file("first.flac", fixture());
    const second = await file("second.flac", fixture());
    await expect(
      readFlacPreservation(second, { expected: await lstatSourceIdentity(first) })
    ).rejects.toThrow();
    const controller = new AbortController();
    controller.abort();
    await expect(readFlacPreservation(first, { signal: controller.signal })).rejects.toThrow();
  });

  it("rejects a path replacement during descriptor reads even with identical bytes", async () => {
    const target = await file("original.flac", fixture());
    const handle = await fs.open(target, "r");
    const originalRead = handle.read.bind(handle);
    let swapped = false;
    vi.spyOn(handle, "read").mockImplementation(async (...args: Parameters<typeof handle.read>) => {
      const answer = await originalRead(...args);
      if (!swapped) {
        swapped = true;
        await fs.rename(target, `${target}.retained`);
        await fs.writeFile(target, fixture(), { flag: "wx" });
      }
      return answer;
    });
    vi.mocked(fs.open).mockResolvedValueOnce(handle);
    await expect(readFlacPreservation(target)).rejects.toThrow();
  });

  it("preserves vendor BOM instead of normalizing distinct vendor bytes", async () => {
    const make = (vendor: string, entries: string[]) =>
      Buffer.concat([
        Buffer.from("fLaC"),
        block(0, streamInfo()),
        block(4, comment(entries, vendor)),
        block(1, Buffer.alloc(8192), true),
        audio,
      ]);
    const source = await readFlacPreservation(
      await file("original.flac", make("\ufeffVendor", titles))
    );
    const entries = [...titles.filter((value) => !/^title=/i.test(value)), "TITLE=Corrected"];
    const derived = await readFlacPreservation(await file("copy.flac", make("Vendor", entries)));
    expect(source.comments?.vendor).toBe("\ufeffVendor");
    expect(() => assertFlacTitlePreserved(source, derived, "Corrected")).toThrow();
  });

  it("refuses malformed UTF-8 instead of silently replacing comment bytes", async () => {
    const invalid = Buffer.concat([
      Buffer.from("fLaC"),
      block(0, streamInfo()),
      block(
        4,
        Buffer.concat([
          little(0),
          little(1),
          little(8),
          Buffer.from([65, 82, 84, 73, 83, 84, 61, 255]),
        ])
      ),
      block(1, Buffer.alloc(8192), true),
      audio,
    ]);
    await expect(readFlacPreservation(await file("invalid.flac", invalid))).rejects.toThrow();
  });
});
