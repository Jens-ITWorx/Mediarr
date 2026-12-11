import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChapterRecord } from "./chapters.js";
import {
  generateM4B,
  M4B_CHAPTER_MUX_TOLERANCE_MS,
  type FfmpegRunner,
  type FfmpegRunOptions,
} from "./m4b.js";

describe("M4B validation before source recycling", () => {
  let directory: string;
  let source: string;
  let calls: { args: string[]; options: FfmpegRunOptions | undefined }[];
  let probeCalls: number;
  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "mediarr-m4b-validation-"));
    source = path.join(directory, "original.mp3");
    writeFileSync(source, "untouched source bytes");
    calls = [];
    probeCalls = 0;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    expect(readFileSync(source, "utf8")).toBe("untouched source bytes");
    expect(path.dirname(directory)).toBe(path.resolve(tmpdir()));
    rmSync(directory, { recursive: true, force: true });
  });

  const chapter = (idx: number): ChapterRecord => ({
    idx,
    title: `Chapter ${idx + 1}`,
    startSeconds: idx * 30,
    endSeconds: (idx + 1) * 30,
    source: "manual",
    locked: true,
    provenance: null,
  });
  async function convert(
    options: {
      duration?: string | null;
      streamDuration?: string;
      expectedDuration?: number;
      requestedChapters?: ChapterRecord[];
      outputChapterCount?: number;
      outputChapters?: { start_time?: string; end_time?: string; tags?: { title?: string } }[];
      requestedTags?: Record<string, string | null | undefined>;
      outputTags?: Record<string, string>;
      decode?: "failure" | "throw" | "abort" | "reported-error";
      controller?: AbortController;
      timeoutMs?: number;
      omitOutput?: boolean;
      outputCodecs?: (string | null)[];
      duringProbe?: (outputPath: string) => void | Promise<void>;
      duringDecode?: (outputPath: string) => void | Promise<void>;
    } = {}
  ) {
    const outputPath = path.join(directory, "generated.m4b");
    const ffmpeg: FfmpegRunner = async (args, runOptions) => {
      calls.push({ args: [...args], options: runOptions });
      if (args.includes("-version")) return { code: 0, stdout: "ffmpeg version 5.1.9", stderr: "" };
      if (args.includes("null")) {
        await options.duringDecode?.(outputPath);
        if (options.decode === "throw") throw new Error("private native decoder path and details");
        if (options.decode === "abort")
          options.controller!.abort(new Error("fixture decode cancellation"));
        return {
          code: options.decode === "failure" ? 1 : 0,
          stdout: "",
          stderr: options.decode === "reported-error" ? "invalid audio packet" : "",
        };
      }
      if (!options.omitOutput) writeFileSync(outputPath, "fixture output");
      return { code: 0, stdout: "", stderr: "" };
    };
    return generateM4B({
      sourceFiles: [source],
      outputPath,
      stagingDir: directory,
      expectedDurationSeconds: options.expectedDuration ?? 60,
      chapters: options.requestedChapters ?? [],
      ...(options.requestedTags ? { tags: options.requestedTags } : {}),
      ...(options.controller ? { signal: options.controller.signal } : {}),
      ...(options.timeoutMs ? { ffmpegTimeoutMs: options.timeoutMs } : {}),
      ffmpeg,
      probeRunner: async () => {
        probeCalls++;
        await options.duringProbe?.(outputPath);
        return JSON.stringify({
          format: {
            format_name: "mov,mp4,m4a",
            ...(options.duration === null ? {} : { duration: options.duration ?? "60" }),
            tags: options.outputTags ?? {},
          },
          streams: (options.outputCodecs ?? ["aac"]).map((codec) => ({
            codec_type: "audio",
            ...(codec === null ? {} : { codec_name: codec }),
            ...(options.streamDuration === undefined ? {} : { duration: options.streamDuration }),
          })),
          chapters:
            options.outputChapters ??
            Array.from({ length: options.outputChapterCount ?? 0 }, (_, idx) => ({
              start_time: String(idx * 30),
              end_time: String((idx + 1) * 30),
              tags: { title: `Chapter ${idx + 1}` },
            })),
        });
      },
    });
  }

  it.each([["aac", "mp3"], ["aac", null], ["alac"]])(
    "refuses output streams that disagree with the requested AAC recipe: %j",
    async (...outputCodecs) => {
      const result = await convert({ outputCodecs });
      expect(result.status).toBe("validation-failed");
      expect(result.provenance.outputChecksum).toBeNull();
      expect(result.reason).toMatch(/stream.*AAC/i);
      expect(calls.some(({ args }) => args.includes("-xerror"))).toBe(false);
    }
  );

  it.each([null, "NaN", "Infinity", "0", "-1"])(
    "rejects unreadable or nonpositive duration %s",
    async (duration) => {
      const result = await convert({ duration });
      expect(result.status).toBe("validation-failed");
      expect(result.outputPath).toBeNull();
      expect(result.reason).toContain("duration is missing or invalid");
    }
  );
  it.each(["NaN", "Infinity", "0", "-1"])(
    "does not override explicitly invalid container duration %s with a valid stream",
    async (duration) => {
      const result = await convert({ duration, streamDuration: "60" });
      expect(result.status).toBe("validation-failed");
      expect(result.reason).toContain("duration is missing or invalid");
      expect(calls.some(({ args }) => args.includes("-xerror"))).toBe(false);
    }
  );
  it("uses measured stream duration only when aggregate duration is absent", async () => {
    expect((await convert({ duration: null, streamDuration: "60" })).status).toBe("generated");
  });
  it("rejects a truncated short recording before returning an output for commit", async () => {
    const result = await convert({ duration: "12", expectedDuration: 60 });
    expect(result.status).toBe("validation-failed");
    expect(result.outputPath).toBeNull();
    expect(result.reason).toContain("deviates from expected 60s");
  });
  it("accepts small codec padding and records the verified checksum", async () => {
    const result = await convert({ duration: "60.04" });
    expect(result.status).toBe("generated");
    expect(result.provenance.outputChecksum).toMatch(/^[a-f0-9]{64}$/);
  });
  it("rejects losing just one of the requested chapters", async () => {
    const result = await convert({
      requestedChapters: [chapter(0), chapter(1)],
      outputChapterCount: 1,
    });
    expect(result.status).toBe("validation-failed");
    expect(result.reason).toBe("requested 2 chapters but generated 1");
  });
  it("accepts the complete requested chapter count", async () => {
    const result = await convert({
      requestedChapters: [chapter(0), chapter(1)],
      outputChapterCount: 2,
    });
    expect(result.status).toBe("generated");
  });
  it("requires a readable output checksum even if the probe reported valid audio", async () => {
    const result = await convert({ omitOutput: true });
    expect(result.status).toBe("validation-failed");
    expect(result.outputPath).toBeNull();
    expect(result.reason).toContain("checksum could not be verified");
  });

  const requestedTags = {
    title: "Recorded Title",
    artist: "Recorded Author",
    album: "Recorded Album",
    album_artist: "Album Author",
    composer: "Recorded Narrator",
    date: "2026",
  };
  it.each(
    Object.keys(requestedTags).flatMap((key) =>
      ["missing", "different"].map((change) => ({ key, change }))
    )
  )(
    "refuses $change requested runtime tag $key before decode or checksum",
    async ({ key, change }) => {
      const tags: Record<string, string> = { ...requestedTags };
      if (change === "missing") delete tags[key];
      else tags[key] = "Different recorded value";
      const result = await convert({ requestedTags, outputTags: tags });
      expect(result.status).toBe("validation-failed");
      expect(result.outputPath).toBeNull();
      expect(result.provenance.outputChecksum).toBeNull();
      expect(calls.some((call) => call.args.includes("null"))).toBe(false);
    }
  );
  it("accepts exact runtime tags through the existing named tag aliases", async () => {
    const result = await convert({
      requestedTags,
      outputTags: {
        TITLE: requestedTags.title,
        AUTHOR: requestedTags.artist,
        ALBUM: requestedTags.album,
        ALBUMARTIST: requestedTags.album_artist,
        READER: requestedTags.composer,
        YEAR: requestedTags.date,
      },
    });
    expect(result.status).toBe("generated");
  });
  it.each([
    { unsupported: "unverifiable tag" },
    { artist: "Author One", author: "Conflicting Author" },
  ])(
    "refuses unprovable requested tag evidence before native effects: %j",
    async (requestedTags) => {
      const result = await convert({ requestedTags });
      expect(result.status).toBe("validation-failed");
      expect(calls).toEqual([]);
      expect(probeCalls).toBe(0);
    }
  );
  it.each([
    { label: "wrong title", start_time: "0", end_time: "30", tags: { title: "Wrong chapter" } },
    { label: "shifted start", start_time: "1", end_time: "30", tags: { title: "Chapter 1" } },
    { label: "shifted end", start_time: "0", end_time: "29", tags: { title: "Chapter 1" } },
    {
      label: "infinite start",
      start_time: "Infinity",
      end_time: "30",
      tags: { title: "Chapter 1" },
    },
    { label: "NaN end", start_time: "0", end_time: "NaN", tags: { title: "Chapter 1" } },
    { label: "missing end", start_time: "0", tags: { title: "Chapter 1" } },
    { label: "inverted interval", start_time: "30", end_time: "0", tags: { title: "Chapter 1" } },
  ])("refuses equal-count chapters with $label", async ({ label: _label, ...outputChapter }) => {
    const result = await convert({
      requestedChapters: [chapter(0)],
      outputChapters: [outputChapter],
    });
    expect(result.status).toBe("validation-failed");
    expect(result.provenance.outputChecksum).toBeNull();
    expect(calls.some((call) => call.args.includes("null"))).toBe(false);
  });
  it.each([NaN, Infinity, -Infinity])(
    "rejects nonfinite input chapter time %s before native effects",
    async (startSeconds) => {
      const result = await convert({
        requestedChapters: [{ ...chapter(0), startSeconds }],
        outputChapterCount: 1,
      });
      expect(result.status).toBe("validation-failed");
      expect(calls).toEqual([]);
      expect(probeCalls).toBe(0);
    }
  );
  it.each(["failure", "throw", "abort", "reported-error"] as const)(
    "refuses complete output decode %s without issuing a checksum or output path",
    async (decode) => {
      const result = await convert({ decode, controller: new AbortController() });
      expect(result.status).toBe("validation-failed");
      expect(result.outputPath).toBeNull();
      expect(result.provenance.outputChecksum).toBeNull();
      expect(result.reason).not.toContain("private native");
      expect(calls.filter((call) => call.args.includes("null"))).toHaveLength(1);
    }
  );
  it("requires one complete bounded cancellable decode after probe before checksum", async () => {
    const controller = new AbortController();
    const result = await convert({ controller, timeoutMs: 12345 });
    expect(result.status).toBe("generated");
    expect(probeCalls).toBe(1);
    expect(calls).toHaveLength(3);
    const decode = calls[2]!;
    expect(decode.args).toEqual(
      expect.arrayContaining([
        "-nostdin",
        "-xerror",
        "-err_detect",
        "explode",
        "-i",
        path.join(directory, "generated.m4b"),
        "-map",
        "0:a",
        "-f",
        "null",
        "-",
      ])
    );
    expect(decode.args).not.toEqual(expect.arrayContaining(["-t"]));
    expect(decode.options).toMatchObject({
      signal: controller.signal,
      timeoutMs: 12345,
      maxOutputBytes: 1024 * 1024,
    });
    expect(result.provenance.outputChecksum).toMatch(/^[a-f0-9]{64}$/);
  });
  it.each([NaN, Infinity, -Infinity])(
    "rejects nonfinite input chapter end %s before native effects",
    async (endSeconds) => {
      expect((await convert({ requestedChapters: [{ ...chapter(0), endSeconds }] })).status).toBe(
        "validation-failed"
      );
      expect(calls).toEqual([]);
      expect(probeCalls).toBe(0);
    }
  );
  it.each([
    [chapter(0), { ...chapter(1), idx: 0 }],
    [{ ...chapter(0), endSeconds: 31 }, chapter(1)],
    [{ ...chapter(0), startSeconds: 30, endSeconds: 0 }],
    [{ ...chapter(0), startSeconds: -1 }],
    [{ ...chapter(0), endSeconds: 61 }],
    [{ ...chapter(0), title: " " }],
  ])(
    "refuses invalid input chapter recipes before native effects: %j",
    async (...requestedChapters) => {
      expect((await convert({ requestedChapters })).status).toBe("validation-failed");
      expect(calls).toEqual([]);
      expect(probeCalls).toBe(0);
    }
  );
  it("compares sorted requested chapters using rounded millisecond serialization", async () => {
    const result = await convert({
      requestedChapters: [
        { ...chapter(1), startSeconds: 30.0004 },
        { ...chapter(0), endSeconds: 30.0004 },
      ],
      outputChapterCount: 2,
    });
    expect(result.status).toBe("generated");
    expect(readFileSync(path.join(directory, "ffmeta.txt"), "utf8")).toContain(
      "START=0\nEND=30000\ntitle=Chapter 1"
    );
    expect(readFileSync(path.join(directory, "ffmeta.txt"), "utf8")).toContain(
      "START=30000\nEND=60000\ntitle=Chapter 2"
    );
  });
  it.each([1, 2])(
    "enforces exactly one millisecond mux tolerance at %i ms drift",
    async (milliseconds) => {
      expect(M4B_CHAPTER_MUX_TOLERANCE_MS).toBe(1);
      const result = await convert({
        requestedChapters: [chapter(0)],
        outputChapters: [
          {
            start_time: String(milliseconds / 1000),
            end_time: String(30 + milliseconds / 1000),
            tags: { title: "Chapter 1" },
          },
        ],
      });
      expect(result.status).toBe(milliseconds === 1 ? "generated" : "validation-failed");
    }
  );
  it("verifies the existing one-millisecond recipe for an unspecified requested end", async () => {
    const result = await convert({
      requestedChapters: [{ ...chapter(0), endSeconds: null }],
      outputChapters: [{ start_time: "0", end_time: "0.001", tags: { title: "Chapter 1" } }],
    });
    expect(result.status).toBe("generated");
    expect(readFileSync(path.join(directory, "ffmeta.txt"), "utf8")).toContain("START=0\nEND=1");
  });
  it("refuses unexpected output chapters when none were requested", async () => {
    const result = await convert({ outputChapterCount: 1 });
    expect(result.status).toBe("validation-failed");
    expect(calls.some((call) => call.args.includes("null"))).toBe(false);
  });
  it("does not start native work for an already cancelled conversion", async () => {
    const controller = new AbortController();
    controller.abort();
    expect((await convert({ controller })).status).toBe("validation-failed");
    expect(calls).toEqual([]);
    expect(probeCalls).toBe(0);
  });

  it.each(
    (["probe", "decode"] as const).flatMap((phase) =>
      [false, true].map((sameBytes) => ({ phase, sameBytes }))
    )
  )(
    "refuses a different output object during $phase even with identical bytes: $sameBytes",
    async ({ phase, sameBytes }) => {
      let changed = false;
      const replace = (file: string) => {
        expect(path.dirname(file)).toBe(directory);
        const before = lstatSync(file, { bigint: true });
        const bytes = readFileSync(file);
        const retained = path.join(directory, "retained-validated.m4b");
        renameSync(file, retained);
        writeFileSync(file, sameBytes ? bytes : Buffer.alloc(bytes.length, 0x78));
        const after = lstatSync(file, { bigint: true });
        expect([after.dev, after.ino]).not.toEqual([before.dev, before.ino]);
        expect(readFileSync(retained)).toEqual(bytes);
        changed = true;
      };
      const result = await convert(
        phase === "probe" ? { duringProbe: replace } : { duringDecode: replace }
      );
      expect(changed).toBe(true);
      expect(result.status).toBe("validation-failed");
      expect(result.outputPath).toBeNull();
      expect(result.provenance.outputChecksum).toBeNull();
      expect(result.reason).not.toContain(directory);
    }
  );
  it.each([false, true])(
    "refuses in-place output rewrite after decode success (original bytes restored: %s)",
    async (restore) => {
      let changed = false;
      const result = await convert({
        duringDecode: (file) => {
          expect(path.dirname(file)).toBe(directory);
          const before = lstatSync(file, { bigint: true });
          const bytes = readFileSync(file);
          writeFileSync(file, Buffer.alloc(bytes.length, 0x78));
          if (restore) writeFileSync(file, bytes);
          // Deterministic timestamp evidence, without a sleep or dependence on filesystem clock resolution.
          const stat = lstatSync(file);
          utimesSync(file, stat.atime, new Date(stat.mtimeMs + 2000));
          const after = lstatSync(file, { bigint: true });
          expect([after.dev, after.ino, after.size]).toEqual([before.dev, before.ino, before.size]);
          expect(after.mtimeNs).not.toBe(before.mtimeNs);
          changed = true;
        },
      });
      expect(changed).toBe(true);
      expect(result.status).toBe("validation-failed");
      expect(result.outputPath).toBeNull();
      expect(result.provenance.outputChecksum).toBeNull();
    }
  );
  it("uses exactly two real output snapshot reads for successful probe and full decode", async () => {
    const opened = vi.spyOn(fsp, "open");
    const result = await convert();
    expect(result.status).toBe("generated");
    expect(
      opened.mock.calls.filter(
        ([file, mode]) => file === path.join(directory, "generated.m4b") && mode === "r"
      )
    ).toHaveLength(2);
    expect(calls.filter((call) => call.args.includes("null"))).toHaveLength(1);
  });
});
