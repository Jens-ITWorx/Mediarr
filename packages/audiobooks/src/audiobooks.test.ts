import { describe, expect, it } from "vitest";
import { NamingEngine } from "@mediarr/naming";
import {
  audioFamily,
  extensionMatchesTruth,
  probeAudiobookFile,
  type AudioProbeRunner,
} from "./probe.js";
import {
  MAX_AUDIOBOOK_DISC_INDEX,
  MAX_AUDIOBOOK_MISSING_PARTS,
  MAX_AUDIOBOOK_PART_COUNT,
  MAX_AUDIOBOOK_PART_INDEX,
  parseFilenameEvidence,
  resolveAudiobookFiles,
} from "./resolver.js";
import { applyChapterEvidence, validateChapters, type ChapterRecord } from "./chapters.js";
import { aliasesFromIdentifiers, mergeRespectingLocks, namespaceFor } from "./identity.js";
import { buildOpf, buildSidecars } from "./sidecars.js";
import { buildConcatList, buildFfmetadata } from "./m4b.js";

/** Build ffprobe JSON for a synthetic audio file. */
function ffprobeJson(o: {
  codec?: string;
  format?: string;
  duration?: number;
  channels?: number;
  tags?: Record<string, string>;
  chapters?: { start: number; end: number; title: string }[];
  cover?: boolean;
}): string {
  const streams: unknown[] = [
    {
      codec_type: "audio",
      codec_name: o.codec ?? "mp3",
      channels: o.channels ?? 2,
      duration: String(o.duration ?? 60),
      tags: {},
    },
  ];
  if (o.cover)
    streams.push({ codec_type: "video", codec_name: "mjpeg", disposition: { attached_pic: 1 } });
  return JSON.stringify({
    format: {
      format_name: o.format ?? "mp3",
      duration: String(o.duration ?? 60),
      bit_rate: "128000",
      tags: o.tags ?? {},
    },
    streams,
    chapters: (o.chapters ?? []).map((c) => ({
      start_time: String(c.start),
      end_time: String(c.end),
      tags: { title: c.title },
    })),
  });
}

describe("probe — Media Truth from bytes, not extension", () => {
  const runner =
    (json: string): AudioProbeRunner =>
    async () =>
      json;

  it("reads container/codec/duration/tags/chapters/cover", async () => {
    const p = await probeAudiobookFile(
      "x.m4b",
      runner(
        ffprobeJson({
          codec: "aac",
          format: "mov,mp4,m4a",
          duration: 3600,
          tags: {
            title: "The Way of Kings",
            artist: "Brandon Sanderson",
            composer: "Michael Kramer",
            album: "Stormlight",
          },
          chapters: [
            { start: 0, end: 1800, title: "Ch 1" },
            { start: 1800, end: 3600, title: "Ch 2" },
          ],
          cover: true,
        })
      )
    );
    expect(p.container).toBe("mp4-aac");
    expect(p.durationSeconds).toBe(3600);
    expect(p.tags.author).toBe("Brandon Sanderson");
    expect(p.tags.narrator).toBe("Michael Kramer");
    expect(p.chapters).toHaveLength(2);
    expect(p.hasCover).toBe(true);
  });

  it("catches a misleading extension (an .mp3 that is really AAC)", async () => {
    const p = await probeAudiobookFile(
      "book.mp3",
      runner(ffprobeJson({ codec: "aac", format: "mov,mp4,m4a" }))
    );
    expect(p.container).toBe("mp4-aac");
    expect(extensionMatchesTruth(".mp3", p)).toBe(false); // claim mpeg-audio ≠ measured mp4-aac
  });

  it("accepts an honest extension", async () => {
    const p = await probeAudiobookFile(
      "book.mp3",
      runner(ffprobeJson({ codec: "mp3", format: "mp3" }))
    );
    expect(extensionMatchesTruth(".mp3", p)).toBe(true);
  });

  it("audioFamily maps codecs/containers coarsely", () => {
    expect(audioFamily("mp3", "mp3")).toBe("mpeg-audio");
    expect(audioFamily("aac", "mov,mp4,m4a")).toBe("mp4-aac");
    expect(audioFamily("flac", "flac")).toBe("flac");
  });
});

describe("resolver — deterministic ordering (never lexicographic)", () => {
  it.each([
    "Book Part 10001.mp3",
    "Book CD1000 Track01.mp3",
    "Book 1 of 10001.mp3",
    "Book 10001.mp3",
  ])(
    "reviews an oversized numeric filename token without adopting a trailing chunk: %s",
    (file) => {
      expect(resolveAudiobookFiles([{ path: file }])).toMatchObject({
        complete: false,
        parts: [],
        missing: [],
        ambiguous: [file],
      });
    }
  );

  it.each([10000, 10001])(
    "reviews out-of-range embedded part %i without expanding gaps",
    (track) => {
      const result = resolveAudiobookFiles([{ path: "book.mp3", disc: 1, track }], {
        expectedPartCount: 1,
      });
      expect(result.complete).toBe(false);
      expect(result.parts).toEqual([]);
      expect(result.missing).toEqual([]);
      expect(result.ambiguous).toEqual(["book.mp3"]);
      expect(result.warnings.length).toBeGreaterThan(0);
    }
  );

  it("reviews an oversized expected count without expanding synthetic rows", () => {
    const result = resolveAudiobookFiles([{ path: "book.mp3", track: 1 }], {
      expectedPartCount: 10000,
    });
    expect(result.complete).toBe(false);
    expect(result.parts).toEqual([]);
    expect(result.missing).toEqual([]);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it("applies the missing-part budget across discs before allocating gaps", () => {
    const result = resolveAudiobookFiles([
      { path: "disc-a.mp3", disc: 1, track: 3000 },
      { path: "disc-b.mp3", disc: 2, track: 3000 },
    ]);
    expect(result.complete).toBe(false);
    expect(result.parts).toEqual([]);
    expect(result.missing).toEqual([]);
    expect(result.ambiguous).toEqual(["disc-a.mp3", "disc-b.mp3"]);
  });

  it.each([1e100, Infinity, -Infinity, NaN, 1.5, 0, -1, Number.MAX_SAFE_INTEGER + 1])(
    "reviews invalid embedded track %s rather than adopting part one",
    (track) => {
      const result = resolveAudiobookFiles([{ path: "Book Part 01.mp3", track }], {
        expectedPartCount: 1,
      });
      expect(result).toMatchObject({
        complete: false,
        parts: [],
        missing: [],
        ambiguous: ["Book Part 01.mp3"],
      });
      expect(result.warnings).toHaveLength(1);
    }
  );

  it.each([1e100, Infinity, -Infinity, NaN, 1.5, 0, -1, MAX_AUDIOBOOK_DISC_INDEX + 1])(
    "reviews invalid embedded disc %s",
    (disc) => {
      const result = resolveAudiobookFiles([{ path: "book.mp3", track: 1, disc }]);
      expect(result).toMatchObject({ complete: false, parts: [], missing: [] });
      expect(result.warnings).toHaveLength(1);
    }
  );

  it.each([1e100, Infinity, -Infinity, NaN, 1.5, 0, -1, MAX_AUDIOBOOK_PART_COUNT + 1])(
    "reviews invalid expected count %s",
    (expectedPartCount) => {
      const result = resolveAudiobookFiles([{ path: "book.mp3", track: 1 }], { expectedPartCount });
      expect(result).toMatchObject({
        complete: false,
        parts: [],
        missing: [],
        expectedPartCount: null,
      });
    }
  );

  it.each([null, undefined])("preserves unknown track/disc/count (%s)", (unknown) => {
    expect(
      resolveAudiobookFiles(
        [{ path: "book.mp3", ...(unknown === undefined ? {} : { track: unknown, disc: unknown }) }],
        unknown === undefined ? {} : { expectedPartCount: unknown }
      )
    ).toMatchObject({ complete: true, parts: [{ disc: 1, part: 1 }], missing: [] });
  });

  it.each(["Book Part 0000.mp3", "Book CD0 Track01.mp3", "Book 1 of 4097.mp3"])(
    "reviews invalid filename ordering without synthesizing rows: %s",
    (file) => {
      expect(resolveAudiobookFiles([{ path: file }])).toMatchObject({
        complete: false,
        parts: [],
        missing: [],
      });
    }
  );

  it("retains complete multi-disc ordering through the disc boundary", () => {
    const result = resolveAudiobookFiles(
      [
        { path: "z", disc: MAX_AUDIOBOOK_DISC_INDEX, track: 2 },
        { path: "b", disc: 1, track: 2 },
        { path: "a", disc: 1, track: 1 },
        { path: "y", disc: MAX_AUDIOBOOK_DISC_INDEX, track: 1 },
      ],
      { expectedPartCount: 4 }
    );
    expect(result.complete).toBe(true);
    expect(result.parts.map(({ disc, part }) => [disc, part])).toEqual([
      [1, 1],
      [1, 2],
      [MAX_AUDIOBOOK_DISC_INDEX, 1],
      [MAX_AUDIOBOOK_DISC_INDEX, 2],
    ]);
  });

  it("accepts exactly the global missing-part budget but reviews one extra gap", () => {
    const first = MAX_AUDIOBOOK_MISSING_PARTS / 2 + 1;
    const files = [
      { path: "a", disc: 1, track: first },
      { path: "b", disc: 2, track: first },
    ];
    const boundary = resolveAudiobookFiles(files);
    expect(boundary.complete).toBe(false);
    expect(boundary.parts).toHaveLength(2);
    expect(boundary.missing).toHaveLength(MAX_AUDIOBOOK_MISSING_PARTS);
    const over = resolveAudiobookFiles([files[0]!, { ...files[1]!, track: first + 1 }]);
    expect(over).toMatchObject({ complete: false, parts: [], missing: [] });
  });

  it("includes expected-count expansion in the global missing budget", () => {
    expect(
      resolveAudiobookFiles([{ path: "a", track: 3000 }], { expectedPartCount: 2000 })
    ).toMatchObject({ complete: false, parts: [], missing: [] });
  });

  it("checks the part-index boundary independently of the missing budget", () => {
    const atLimit = resolveAudiobookFiles([{ path: "a", track: MAX_AUDIOBOOK_PART_INDEX }]);
    expect(atLimit.warnings[0]).toMatch(/missing-part evidence/);
    const overLimit = resolveAudiobookFiles([{ path: "a", track: MAX_AUDIOBOOK_PART_INDEX + 1 }]);
    expect(overLimit.warnings[0]).toMatch(/ordering evidence/);
  });

  it("accepts the input/expected count boundary and bounds overcount review output", () => {
    const files = Array.from({ length: MAX_AUDIOBOOK_PART_COUNT }, (_, i) => ({
      path: `part-${i}`,
      track: i + 1,
    }));
    const before = structuredClone(files);
    expect(
      resolveAudiobookFiles(files, { expectedPartCount: MAX_AUDIOBOOK_PART_COUNT }).complete
    ).toBe(true);
    expect(files).toEqual(before);
    const result = resolveAudiobookFiles([...files, { path: "extra", track: 1 }]);
    expect(result).toMatchObject({ complete: false, parts: [], missing: [], duplicates: [] });
    expect(result.ambiguous).toHaveLength(MAX_AUDIOBOOK_PART_COUNT);
    expect(result.warnings).toHaveLength(1);
  });

  it("bounds ambiguous ordering and warnings at the supported file count", () => {
    const files = Array.from({ length: MAX_AUDIOBOOK_PART_COUNT }, () => ({
      path: "unlabelled.mp3",
    }));
    const result = resolveAudiobookFiles(files);
    expect(result.complete).toBe(false);
    expect(result.parts).toHaveLength(MAX_AUDIOBOOK_PART_COUNT);
    expect(result.ambiguous).toHaveLength(MAX_AUDIOBOOK_PART_COUNT);
    expect(result.warnings).toHaveLength(1);
  });

  it("embedded disc/track wins over filename", () => {
    const r = resolveAudiobookFiles([
      { path: "/x/zzz.mp3", disc: 1, track: 1, durationSeconds: 100 },
      { path: "/x/aaa.mp3", disc: 1, track: 2, durationSeconds: 100 },
    ]);
    expect(r.parts.map((p) => p.part)).toEqual([1, 2]);
    expect(r.parts[0]!.path).toBe("/x/zzz.mp3"); // track 1, though "zzz" sorts last
    expect(r.complete).toBe(true);
  });

  it("parses structured filename evidence (Part / CD / N of M)", () => {
    expect(parseFilenameEvidence("Dune - Part 03.mp3").part).toBe(3);
    expect(parseFilenameEvidence("Dune CD2 Track05.mp3")).toMatchObject({ disc: 2, part: 5 });
    expect(parseFilenameEvidence("Dune 7 of 12.mp3")).toMatchObject({ part: 7, total: 12 });
    expect(parseFilenameEvidence("Dune (2021) 04.mp3").part).toBe(4); // 2021 is a year, not the part
  });

  it("detects missing parts against expected count", () => {
    const r = resolveAudiobookFiles(
      [
        { path: "p1.mp3", track: 1, durationSeconds: 10 },
        { path: "p2.mp3", track: 2, durationSeconds: 10 },
        { path: "p3.mp3", track: 3, durationSeconds: 10 },
      ],
      { expectedPartCount: 4 }
    );
    expect(r.complete).toBe(false);
    expect(r.missing.length).toBeGreaterThan(0);
  });

  it("detects a gap and duplicates", () => {
    const gap = resolveAudiobookFiles([
      { path: "a", track: 1 },
      { path: "c", track: 3 },
    ]);
    expect(gap.missing).toContainEqual({ disc: 1, part: 2, reason: "gap in part sequence" });
    const dup = resolveAudiobookFiles([
      { path: "a", track: 1 },
      { path: "b", track: 1 },
    ]);
    expect(dup.duplicates).toHaveLength(1);
  });

  it("flags ambiguous files with no ordering evidence", () => {
    const r = resolveAudiobookFiles([{ path: "/x/intro.mp3" }, { path: "/x/outro.mp3" }]);
    expect(r.ambiguous.length).toBe(2);
    expect(r.complete).toBe(false);
  });
});

describe("chapters — validation + manual lock wins", () => {
  it("rejects an explicit end beyond the known timeline without changing the input", () => {
    const chapters = [{ idx: 0, title: "Draft", startSeconds: 10, endSeconds: 50 }];
    const before = structuredClone(chapters);
    expect(validateChapters(chapters, 20)).toContainEqual({
      idx: 0,
      problem: "beyond-timeline",
      detail: "end 50s > 20s",
    });
    expect(chapters).toEqual(before);
  });

  it.each([20, 20.5, 21, null, undefined])(
    "accepts the end boundary/tolerance or open end: %s",
    (endSeconds) => {
      expect(
        validateChapters(
          [
            {
              idx: 0,
              title: "Boundary",
              startSeconds: 10,
              ...(endSeconds === undefined ? {} : { endSeconds }),
            },
          ],
          20
        )
      ).toEqual([]);
    }
  );

  it.each([null, undefined])("retains unknown-duration evidence: %s", (duration) => {
    expect(
      validateChapters([{ idx: 0, title: "Unknown", startSeconds: 10, endSeconds: 50 }], duration)
    ).toEqual([]);
  });

  it("retains the start tolerance and rejects ends immediately beyond it", () => {
    expect(validateChapters([{ idx: 0, title: "Boundary", startSeconds: 21 }], 20)).toEqual([]);
    expect(
      validateChapters([{ idx: 0, title: "Outside", startSeconds: 21.001 }], 20).some(
        (i) => i.problem === "beyond-timeline"
      )
    ).toBe(true);
    expect(
      validateChapters(
        [{ idx: 0, title: "Outside", startSeconds: 10, endSeconds: 21.001 }],
        20
      ).some((i) => i.problem === "beyond-timeline")
    ).toBe(true);
  });

  it("validates order/overlap/timeline", () => {
    const issues = validateChapters(
      [
        { idx: 0, title: "A", startSeconds: 0, endSeconds: 100 },
        { idx: 1, title: "", startSeconds: 50, endSeconds: 40 },
      ],
      200
    );
    expect(issues.some((i) => i.problem === "overlap")).toBe(true);
    expect(issues.some((i) => i.problem === "start-after-end")).toBe(true);
    expect(issues.some((i) => i.problem === "empty-title")).toBe(true);
  });

  it("a provider lookup cannot overwrite a manual lock", () => {
    const current: ChapterRecord[] = [
      {
        idx: 0,
        title: "Manual Ch1",
        startSeconds: 0,
        endSeconds: 100,
        source: "manual",
        locked: true,
        provenance: "user",
      },
    ];
    const refused = applyChapterEvidence(
      current,
      [{ idx: 0, title: "Provider Ch1", startSeconds: 0 }],
      "provider"
    );
    expect(refused.applied).toBe(false);
    expect(refused.skippedLocked).toBe(1);
    expect(refused.result[0]!.title).toBe("Manual Ch1");
    // manual input always applies + locks
    const manual = applyChapterEvidence(
      current,
      [{ idx: 0, title: "New", startSeconds: 0 }],
      "manual"
    );
    expect(manual.applied).toBe(true);
    expect(manual.result[0]!.locked).toBe(true);
  });
});

describe("identity — ids are provenance-tagged aliases, audible ≠ amazon", () => {
  it("keeps audible-asin and amazon-asin in distinct namespaces", () => {
    expect(namespaceFor("audible-asin")).toBe("audible.asin");
    expect(namespaceFor("amazon-asin")).toBe("amazon.asin");
    const aliases = aliasesFromIdentifiers([
      { type: "audible-asin", value: "B0036", provider: "audible" },
      { type: "amazon-asin", value: "03765", provider: "amazon" },
      { type: "isbn", value: "9780765326355", provider: "openlibrary" },
    ]);
    expect(aliases.map((a) => a.namespace).sort()).toEqual(["amazon.asin", "audible.asin", "isbn"]);
  });

  it("provider evidence never overwrites a locked field", () => {
    const { merged, rejected } = mergeRespectingLocks(
      { narrators: "Scott Brick", publisher: "old" },
      { narrators: "Wrong", publisher: "Penguin" },
      ["narrators"]
    );
    expect(merged.narrators).toBe("Scott Brick");
    expect(merged.publisher).toBe("Penguin");
    expect(rejected).toEqual(["narrators"]);
  });
});

describe("sidecars + naming — deterministic, escaped, Audiobookshelf-shaped", () => {
  it("OPF escapes hostile text and includes ids", () => {
    const opf = buildOpf({
      title: "Evil <script>",
      authors: ["A & B"],
      narrators: ["N"],
      isbn: "123",
      asin: "B00",
    });
    expect(opf).toContain("Evil &lt;script&gt;");
    expect(opf).toContain("A &amp; B");
    expect(opf).toContain('opf:scheme="ASIN"');
    expect(
      buildSidecars({ title: "T", authors: ["A"], narrators: [] }).some(
        (s) => s.name === "metadata.opf"
      )
    ).toBe(true);
  });

  it("naming collapses Author/Series/Book to Author/Book when no series, and pads parts", () => {
    const naming = new NamingEngine();
    const noSeries = naming.audiobook({
      author: "Andy Weir",
      title: "Project Hail Mary",
      extension: ".m4b",
    });
    expect(noSeries.folders).toEqual(["Andy Weir", "Project Hail Mary"]);
    expect(noSeries.fileName).toBe("Project Hail Mary.m4b");
    const withSeries = naming.audiobook({
      author: "B Sanderson",
      series: "Stormlight",
      title: "The Way of Kings",
      part: 2,
      extension: ".mp3",
    });
    expect(withSeries.folders).toEqual(["B Sanderson", "Stormlight", "The Way of Kings"]);
    expect(withSeries.fileName).toBe("The Way of Kings - Part 002.mp3");
  });

  it("naming sanitizes a path-traversal author name", () => {
    const p = new NamingEngine()
      .audiobook({ author: "../../etc", title: "x", extension: ".m4b" })
      .fullPath("/lib");
    expect(p).not.toContain("..");
    expect(p.startsWith("/lib/")).toBe(true);
  });
});

describe("m4b helpers — safe concat + ffmetadata", () => {
  it("escapes single quotes in the concat list (no breakout)", () => {
    const list = buildConcatList(["/x/it's a book.mp3"]);
    expect(list).toContain("file '/x/it'\\''s a book.mp3'");
  });

  it("writes chapters as ffmetadata blocks in ms", () => {
    const meta = buildFfmetadata({ title: "T" }, [
      {
        idx: 0,
        title: "Ch1",
        startSeconds: 0,
        endSeconds: 1.5,
        source: "embedded",
        locked: false,
        provenance: null,
      },
    ]);
    expect(meta).toContain("[CHAPTER]");
    expect(meta).toContain("TIMEBASE=1/1000");
    expect(meta).toContain("START=0");
    expect(meta).toContain("END=1500");
  });
});
