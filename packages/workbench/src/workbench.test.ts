import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { OwnershipGraph, type FfprobeRunner } from "@mediarr/storage";
import { CandidateAnalyzer, buildPlan, planHash, type WorkbenchMapping } from "./index.js";

let ctx: TestDbContext;
let tmp: string;
const probeMap = new Map<string, string>();
const ffprobe: FfprobeRunner = async (p) => {
  const j = probeMap.get(path.basename(p));
  if (!j) throw new Error("not media");
  return j;
};

it("cancels an in-flight integrity decode without producing a candidate or probing the next file", async () => {
  const controller = new AbortController(), reason = new Error("operator cancelled analysis");
  let begin!: () => void, received: AbortSignal | undefined, probes = 0;
  const started = new Promise<void>(resolve => { begin = resolve; });
  const analysis = new CandidateAnalyzer({
    signal: controller.signal,
    ffprobeRunner: async (file, signal) => {
      expect(signal).toBe(controller.signal);
      probes++;
      return ffprobe(file);
    },
    corruptionRunner: async (_file, signal) => {
      received = signal;
      begin();
      return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  }).analyze([mk("First.2025.mkv", video(7200)), mk("Second.2025.mkv", video(7200))]);
  await started;
  controller.abort(reason);
  await expect(analysis).rejects.toBe(reason);
  expect(received).toBe(controller.signal);
  expect(probes).toBe(1);
});
const video = (dur: number, h = 1080) =>
  JSON.stringify({
    format: { format_name: "matroska", duration: String(dur) },
    streams: [
      { codec_type: "video", codec_name: "hevc", height: h },
      { codec_type: "audio", codec_name: "eac3" },
    ],
  });
const audio = (dur: number) =>
  JSON.stringify({
    format: { format_name: "mp3", duration: String(dur) },
    streams: [{ codec_type: "audio", codec_name: "mp3" }],
  });

function mk(name: string, probe?: string): string {
  const p = path.join(tmp, "in", name);
  writeFileSync(p, Buffer.from(`bytes-${name}`));
  if (probe) probeMap.set(name, probe);
  return p;
}

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-wb-"));
  mkdirSync(path.join(tmp, "in"), { recursive: true });
  probeMap.clear();
});
afterEach(async () => {
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const analyzer = (over: Record<string, string> = {}) =>
  new CandidateAnalyzer({
    ffprobeRunner: ffprobe,
    libraryRoots: {
      movie: "/lib/movies",
      series: "/lib/tv",
      music: "/lib/music",
      comic: "/lib/comics",
      audiobook: "/lib/audiobooks",
      book: "/lib/books",
      ...over,
    },
  });

describe("cross-domain candidate analysis (one workbench, capability matchers)", () => {
  it("matches a movie into the correct representation", async () => {
    const [c] = await analyzer().analyze([mk("Dune.2021.2160p.BluRay.mkv", video(9000, 2160))]);
    expect(c!.match!.domain).toBe("movie");
    expect(c!.status).toBe("matched");
    expect(c!.match!.fields.representation).toBe("2160p");
    expect(c!.destinationPreview).toMatch(/\/lib\/movies\/.*Dune.*2021/);
  });

  it("matches an episode", async () => {
    const [c] = await analyzer().analyze([mk("The.Show.S01E05.1080p.WEB.mkv", video(1400))]);
    expect(c!.match!.domain).toBe("episode");
    expect(c!.match!.fields.season).toBe(1);
    expect(c!.match!.fields.episodes).toEqual([5]);
  });

  it("matches a music track (short audio + track number)", async () => {
    const [c] = await analyzer().analyze([mk("01 - Paranoid Android.flac", audio(240))]);
    expect(c!.match!.domain).toBe("music");
    expect(c!.match!.fields.track).toBe(1);
  });

  it("matches a comic archive by capability (closes M23 manual-import residual)", async () => {
    const [c] = await analyzer().analyze([mk("The Sandman 001.cbz")]); // no probe → not media, ext drives it
    expect(c!.match!.domain).toBe("comic");
    expect(c!.match!.fields.issue).toBe("001"); // issue captured from the filename
  });

  it("matches a long audio file as an audiobook (closes M39 manual-import residual)", async () => {
    const [c] = await analyzer().analyze([mk("Project Hail Mary.m4b", audio(28800))]);
    expect(c!.match!.domain).toBe("audiobook");
    expect(c!.status).toBe("matched");
  });

  it.each([
    ["Ursula K Le Guin - A Wizard of Earthsea.epub", "epub"],
    ["Ursula K Le Guin - A Wizard of Earthsea.pdf", "pdf"],
  ])(
    "matches %s as a Books target with an immutable format representation",
    async (name, format) => {
      const [candidate] = await analyzer().analyze([mk(name)]);
      expect(candidate!.status).toBe("matched");
      expect(candidate!.match!.domain).toBe("book");
      expect(candidate!.match!.fields.format).toBe(format);
      expect(candidate!.destinationPreview).toContain("A Wizard of Earthsea");
      expect(candidate!.representationTarget).toBe(`book:${format}`);
    }
  );

  it("low-confidence / ambiguous candidate → REVIEW, never auto-import", async () => {
    const [c] = await analyzer().analyze([mk("randomclip.mkv", video(120))]); // no year, short → weak movie
    expect(c!.status).toBe("review");
    expect(c!.destinationPreview).toBeNull();
  });

  it("an unsupported file type is flagged, not matched", async () => {
    const [c] = await analyzer().analyze([mk("notes.txt")]);
    expect(c!.status).toBe("unsupported");
  });
});

describe("selected-domain recovery evidence", () => {
  it("keeps a dated podcast file review-only because its filename cannot prove a feed GUID", async () => {
    const filePath = path.join(
      tmp,
      "podcasts",
      "Reliability Weekly",
      "2026-09-14 - Recovery Notes.mp3"
    );
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, "podcast bytes");
    probeMap.set(path.basename(filePath), audio(1200));

    const [candidate] = await new CandidateAnalyzer({
      ffprobeRunner: ffprobe,
      domain: "podcast",
      libraryRoots: { podcast: "/lib/podcasts" },
    }).analyze([filePath]);

    expect(candidate).toMatchObject({
      status: "review",
      confidence: 0.44,
      destinationPreview: null,
      match: {
        domain: "podcast",
        title: "Recovery Notes",
        fields: {
          show: "Reliability Weekly",
          date: "2026-09-14",
          recovery: "review-only-without-feed-guid",
        },
      },
    });
    expect(candidate!.reason).toMatch(/low confidence/i);
  });

  it("requires the stable creator media id before exposing selected creator recovery evidence", async () => {
    const filePath = path.join(
      tmp,
      "creators",
      "Mediarr Updates",
      "2026-09-14 - Release Notes [dQw4w9WgXcQ].mp4"
    );
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, "creator bytes");
    probeMap.set(path.basename(filePath), video(600));

    const [candidate] = await new CandidateAnalyzer({
      ffprobeRunner: ffprobe,
      domain: "creator",
      libraryRoots: { creator: "/lib/creators" },
    }).analyze([filePath]);

    expect(candidate).toMatchObject({
      status: "review",
      confidence: 0.44,
      destinationPreview: null,
      match: {
        domain: "creator",
        title: "Release Notes",
        fields: {
          creator: "Mediarr Updates",
          providerMediaId: "dQw4w9WgXcQ",
          date: "2026-09-14",
          recovery: "review-only-without-current-creator-binding",
        },
      },
    });

    const unprovenPath = path.join(
      tmp,
      "creators",
      "Mediarr Updates",
      "2026-09-14 - Release Notes.mp4"
    );
    writeFileSync(unprovenPath, "creator bytes without stable id");
    probeMap.set(path.basename(unprovenPath), video(600));
    const [unproven] = await new CandidateAnalyzer({
      ffprobeRunner: ffprobe,
      domain: "creator",
      libraryRoots: { creator: "/lib/creators" },
    }).analyze([unprovenPath]);
    expect(unproven).toMatchObject({ status: "review", match: null, destinationPreview: null });
  });

  it("keeps a selected ROM file review-only without platform and edition evidence", async () => {
    const [candidate] = await new CandidateAnalyzer({
      domain: "rom",
      libraryRoots: { rom: "/lib/games" },
    }).analyze([mk("Metroid Prime.iso")]);

    expect(candidate).toMatchObject({
      status: "review",
      confidence: 0.35,
      destinationPreview: null,
      match: {
        domain: "rom",
        title: "Metroid Prime",
        fields: { extension: ".iso", recovery: "review-only-without-platform-edition-proof" },
      },
    });
  });
});

describe("ownership-aware strategy (M29 integration)", () => {
  it("a torrent-owned source is preserved (hardlink), never moved", async () => {
    const g = new OwnershipGraph(ctx.handle.db); // real statIdentity
    const file = mk("Movie.2020.1080p.BluRay.mkv", video(7200));
    await g.ingestTorrent({
      clientId: "qbit",
      hash: "A",
      name: "Movie",
      content: [{ relPath: "Movie.mkv", absPath: file, sizeBytes: 10 }],
    });
    const [c] = await new CandidateAnalyzer({
      ffprobeRunner: ffprobe,
      ownership: g,
      libraryRoots: { movie: tmp },
    }).analyze([file]);
    expect(c!.ownership!.torrentOwned).toBe(true);
    expect(c!.ownership!.mustPreserveSource).toBe(true);
    expect(c!.importStrategy).toBe("hardlink"); // same device → hardlink, preserve source
  });
});

describe("planner — dry-run only", () => {
  const mapping = (
    filePath: string,
    targetPath: string,
    over: Partial<WorkbenchMapping> = {}
  ): WorkbenchMapping => ({
    filePath,
    domain: "movie",
    targetPath,
    strategy: "move",
    sizeBytes: 100,
    preserveSource: false,
    ...over,
  });

  it("dry-run plan downgrades move→hardlink for preserve-source and sums storage delta", () => {
    const plan = buildPlan([
      mapping("/a.mkv", "/lib/a.mkv", { strategy: "copy", sizeBytes: 500 }),
      mapping("/b.mkv", "/lib/b.mkv", { strategy: "move", preserveSource: true }),
    ]);
    expect(plan.totalStorageDeltaBytes).toBe(500); // only the copy duplicates bytes
    expect(plan.items[1]!.strategy).toBe("hardlink"); // preserve-source move → hardlink
    expect(plan.items[1]!.warnings.join()).toMatch(/preserved/);
  });

  it("uses its hash only to identify whether an ephemeral preview changed", () => {
    const base = [mapping("/a.mkv", "/lib/a.mkv", { strategy: "copy" })];
    expect(planHash(buildPlan(base))).toBe(planHash(buildPlan(base)));
    expect(
      planHash(buildPlan([mapping("/a.mkv", "/lib/elsewhere.mkv", { strategy: "copy" })]))
    ).not.toBe(planHash(buildPlan(base)));
  });

  it("does not export the retired client-mapping executor", async () => {
    const publicApi = (await import("./index.js")) as Record<string, unknown>;
    expect(publicApi["WorkbenchExecutor"]).toBeUndefined();
  });
});

describe("fail-closed Media Truth diagnostics", () => {
  it("withholds an actionable destination when a full decode reports corruption", async () => {
    const file = mk("Broken.Movie.2024.1080p.WEB.mkv", video(7200));
    const [candidate] = await new CandidateAnalyzer({
      ffprobeRunner: ffprobe,
      corruptionRunner: async () => ({
        ok: false,
        failureKind: "decode_frame_errors",
        contentProtection: "clear",
        diagnostics: ["invalid NAL unit"],
      }),
      audioFingerprintRunner: async () => `SHA256=${"12".repeat(32)}`,
      libraryRoots: { movie: "/lib/movies" },
    }).analyze([file]);
    expect(candidate!.integrity?.status).toBe("corrupt");
    expect(candidate!.status).toBe("review");
    expect(candidate!.reason).toMatch(/corruption detected/);
    expect(candidate!.destinationPreview).toBeNull();
  });

  it("withholds an actionable destination when required diagnostics are unavailable", async () => {
    const file = mk("Movie.2024.1080p.WEB.mkv", video(7200));
    const [candidate] = await new CandidateAnalyzer({
      ffprobeRunner: ffprobe,
      corruptionRunner: async () => {
        throw new Error("runner unavailable");
      },
      audioFingerprintRunner: async () => null,
      libraryRoots: { movie: "/lib/movies" },
    }).analyze([file]);
    expect(candidate!.integrity?.status).toBe("unavailable");
    expect(candidate!.status).toBe("review");
    expect(candidate!.reason).toMatch(/diagnostics unavailable/);
    expect(candidate!.destinationPreview).toBeNull();
  });
});

describe("explicit import category", () => {
  it("resolves cross-category ambiguity using the selected category and original evidence", async () => {
    const file = mk("01 Audiobook.mp3", audio(1800));
    mk("02 Audiobook.mp3", audio(1800));
    const [automatic] = await analyzer().analyze([file]);
    expect(automatic?.status).toBe("review");
    const [selected] = await new CandidateAnalyzer({
      ffprobeRunner: ffprobe,
      domain: "audiobook",
      libraryRoots: { audiobook: "/lib/audiobooks" },
    }).analyze([file]);
    expect(selected?.match?.domain).toBe("audiobook");
    expect(selected?.status).toBe("matched");
  });

  it("narrows eligible matchers before ranking without inventing evidence", async () => {
    const file = mk("01 Chapter.mp3", audio(1800));
    const selected = new CandidateAnalyzer({
      ffprobeRunner: ffprobe,
      domain: "audiobook",
      libraryRoots: { audiobook: "/lib/audiobooks" },
    });
    const [candidate] = await selected.analyze([file]);
    expect(candidate?.match?.domain).toBe("audiobook");
    expect(candidate?.alternatives).toEqual([]);
    // A category choice cannot raise weak evidence above the automatic-match threshold.
    expect(candidate?.status).toBe("review");
    expect(candidate?.destinationPreview).toBeNull();
  });
  it("does not coerce a movie into the selected audio category", async () => {
    const [candidate] = await new CandidateAnalyzer({
      ffprobeRunner: ffprobe,
      domain: "audiobook",
    }).analyze([mk("Dune.2021.mkv", video(9000))]);
    expect(candidate?.match).toBeNull();
    expect(candidate?.destinationPreview).toBeNull();
  });
  it("retains sufficiently evidenced selected matches", async () => {
    const [candidate] = await new CandidateAnalyzer({
      ffprobeRunner: ffprobe,
      domain: "audiobook",
      libraryRoots: { audiobook: "/lib/audiobooks" },
    }).analyze([mk("Unabridged.m4b", audio(7200))]);
    expect(candidate?.match?.domain).toBe("audiobook");
    expect(candidate?.status).toBe("matched");
    expect(candidate?.destinationPreview).toBeTruthy();
  });
});
