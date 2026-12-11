import { describe, expect, it } from "vitest";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  analyzeFile,
  compareClaimVsActual,
  inspectMediaIntegrity,
  captureDurableMediaIntegrityEvidence,
  canReuseMediaIntegrityEvidence,
  isDurableMediaIntegrityEvidence,
  defaultMediaCorruptionRunner,
} from "./mediatruth.js";

const FIXTURE_2160P_HDR = JSON.stringify({
  format: { format_name: "matroska,webm", duration: "8135.2", bit_rate: "58000000" },
  streams: [
    {
      codec_type: "video",
      codec_name: "hevc",
      width: 3840,
      height: 1608, // 2.39:1 scope — fewer lines than nominal 2160
      color_transfer: "smpte2084",
      bits_per_raw_sample: "10",
      side_data_list: [{ side_data_type: "DOVI configuration record", dv_profile: 8 }],
    },
    { codec_type: "audio", codec_name: "truehd", channels: 8, tags: { language: "eng" } },
    { codec_type: "audio", codec_name: "ac3", channels: 6, tags: { language: "fra" } },
    {
      codec_type: "subtitle",
      tags: { language: "eng" },
      disposition: { forced: 0, hearing_impaired: 1 },
    },
    {
      codec_type: "subtitle",
      tags: { language: "fra" },
      disposition: { forced: 1, hearing_impaired: 0 },
    },
  ],
});

describe("media truth", () => {
  it("records only valid reported stream bitrate without borrowing the container rate", async () => {
    const info = await analyzeFile("/fixture/audio.m4b", async () => JSON.stringify({ format: { bit_rate: "999999" }, streams: ["64000", undefined, "N/A", "-1", "0", "1e5", 64000, "999999999999999999999"].map((bit_rate) => ({ codec_type: "audio", codec_name: "aac", channels: 1, bit_rate })) }));
    expect(info.audio[0]!.bitrate).toBe(64000);
    expect(info.audio.slice(1).every((stream) => !("bitrate" in stream))).toBe(true);
    expect(info.bitrate).toBe(999999);
  });
  it("extracts technical facts from ffprobe output", async () => {
    const info = await analyzeFile("/fake/movie.mkv", async () => FIXTURE_2160P_HDR);
    expect(info.container).toBe("matroska");
    expect(info.durationSeconds).toBeCloseTo(8135.2);
    expect(info.video!.codec).toBe("hevc");
    expect(info.video!.height).toBe(1608);
    expect(info.video!.hdrFormats).toEqual(expect.arrayContaining(["HDR10", "DV"]));
    expect(info.video!.dvProfile).toBe(8);
    expect(info.audio).toHaveLength(2);
    expect(info.audio[0]!.language).toBe("eng");
    expect(info.subtitles[1]!.forced).toBe(true);
    expect(info.subtitles[0]!.hearingImpaired).toBe(true);
  });

  it("accepts a truthful claim (scope aspect ratio does not false-positive)", async () => {
    const info = await analyzeFile("/fake/movie.mkv", async () => FIXTURE_2160P_HDR);
    const mismatches = compareClaimVsActual(
      { resolution: 2160, videoCodec: "x265", hdr: ["DV", "HDR10"] },
      info
    );
    expect(mismatches).toEqual([]);
  });

  it("flags fake quality claims without deleting anything", async () => {
    const sdInfo = await analyzeFile("/fake/fake1080p.mkv", async () =>
      JSON.stringify({
        format: { format_name: "avi", duration: "5400" },
        streams: [{ codec_type: "video", codec_name: "mpeg4", width: 640, height: 352 }],
      })
    );
    const mismatches = compareClaimVsActual(
      { resolution: 1080, videoCodec: "x264", hdr: [] },
      sdInfo
    );
    expect(mismatches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: "resolution", claimed: "1080p" }),
        expect.objectContaining({ field: "codec", claimed: "x264", actual: "mpeg4" }),
      ])
    );
  });

  it("flags claimed-but-absent HDR", async () => {
    const sdrInfo = await analyzeFile("/fake/sdr.mkv", async () =>
      JSON.stringify({
        format: { format_name: "matroska" },
        streams: [{ codec_type: "video", codec_name: "hevc", width: 3840, height: 2160 }],
      })
    );
    const mismatches = compareClaimVsActual(
      { resolution: 2160, videoCodec: "x265", hdr: ["HDR10"] },
      sdrInfo
    );
    expect(mismatches).toEqual([{ field: "hdr", claimed: "HDR10", actual: "SDR" }]);
  });
});

describe("media integrity evidence", () => {
  it.skipIf(process.env.MEDIARR_MEDIA_TRUTH_ACCEPTANCE !== "1")("never calls a native partial AAC decoder error healthy or grants repair from diagnostic text", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mediarr-partial-aac-"));
    try {
      const execute = promisify(execFile);
      const healthy = path.join(dir, "healthy.aac");
      await execute("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2", "-c:a", "aac", "-b:a", "96k", "-f", "adts", healthy], { timeout: 30_000 });
      const bytes = await readFile(healthy);
      const packets = JSON.parse((await execute("ffprobe", ["-v", "error", "-show_packets", "-of", "json", healthy])).stdout).packets as { pos: string; size: string }[];
      const packet = packets[Math.floor(packets.length / 2)]!;
      const position = Number(packet.pos), size = Number(packet.size);
      expect(Number.isSafeInteger(position) && position >= 0 && position + size <= bytes.length).toBe(true);
      const partialBytes = Buffer.from(bytes);
      const headerBytes = (bytes[position + 1]! & 1) === 1 ? 7 : 9;
      partialBytes.fill(0, position + headerBytes, position + size);
      const partial = path.join(dir, "partial.flac");
      await writeFile(partial, partialBytes);
      const clean = await defaultMediaCorruptionRunner(healthy);
      expect(clean).toMatchObject({ ok: true, contentProtection: "clear", diagnostics: [] });
      const native = await execute("ffmpeg", ["-nostdin", "-v", "error", "-max_error_rate", "0", "-err_detect", "crccheck+explode", "-i", partial, "-map", "0:v?", "-map", "0:a?", "-f", "null", "-"], { timeout: 30_000 })
        .then(result => ({ code: 0, stderr: result.stderr }), error => ({ code: error.code as unknown, stderr: error.stderr as unknown }));
      expect([0, 69]).toContain(native.code);
      expect(typeof native.stderr === "string" && native.stderr.trim().length > 0).toBe(true);
      let fingerprints = 0;
      const evidence = await inspectMediaIntegrity(partial, { hasAudio: true, audioFingerprintRunner: async () => { fingerprints++; return null; } });
      expect(evidence.status).not.toBe("healthy");
      expect(fingerprints).toBe(0);
      if (native.code === 0) {
        expect(evidence.status).toBe("unavailable");
        expect(evidence.corruptionOutcome).toBeUndefined();
        expect(evidence.verifiedAudio).toBeUndefined();
        expect(evidence.diagnostics).toEqual(["Full decode emitted error-level diagnostics without a conclusive native failure status"]);
      } else expect(evidence.corruptionOutcome).toBe("ffmpeg-frame-errors-v1");
      expect(await defaultMediaCorruptionRunner(path.join(dir, "does-not-exist.aac"))).toMatchObject({ ok: false, failureKind: "unknown" });
      expect(await readFile(healthy)).toEqual(bytes);
      expect(await readFile(partial)).toEqual(partialBytes);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it("refreshes old corruption caches once when audio identification was not recorded", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mediarr-audio-cache-"));
    const file = path.join(dir, "fixture.bin");
    await writeFile(file, "owned fixture");
    try {
      const captured = await captureDurableMediaIntegrityEvidence(file, {
        hasAudio: false,
        toolVersionRunner: async () => "fixture ffmpeg",
        corruptionRunner: async () => ({ ok: false, failureKind: "decode_frame_errors", contentProtection: "clear" }),
      });
      if (!captured.record) throw new Error("missing record");
      const legacy = { ...captured.record };
      delete (legacy as { audioIdentificationVersion?: number }).audioIdentificationVersion;
      expect(canReuseMediaIntegrityEvidence(legacy, legacy.source)).toBe(false);
      expect(canReuseMediaIntegrityEvidence(captured.record, captured.record.source)).toBe(true);
      expect(canReuseMediaIntegrityEvidence({ ...legacy, evidence: { ...legacy.evidence, status: "healthy" } }, legacy.source)).toBe(true);
      expect(canReuseMediaIntegrityEvidence({ ...legacy, evidence: { ...legacy.evidence, verifiedAudio: { container: "flac", codec: "flac" } } }, legacy.source)).toBe(true);
      const oldHealthy = { ...captured.record, evidence: { ...captured.record.evidence, status: "healthy" as const } };
      delete oldHealthy.decodeDiagnosticsVersion;
      expect(canReuseMediaIntegrityEvidence(oldHealthy, oldHealthy.source)).toBe(false);
      const refreshedHealthy = { ...oldHealthy, decodeDiagnosticsVersion: 1 as const };
      const roundTripped = JSON.parse(JSON.stringify(refreshedHealthy));
      expect(isDurableMediaIntegrityEvidence(roundTripped)).toBe(true);
      expect(canReuseMediaIntegrityEvidence(roundTripped, refreshedHealthy.source)).toBe(true);
      const oldConclusive = { ...captured.record };
      delete oldConclusive.decodeDiagnosticsVersion;
      expect(canReuseMediaIntegrityEvidence(oldConclusive, oldConclusive.source)).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("retries unavailable evidence after an hour and never returns evidence after cancellation", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mediarr-integrity-retry-"));
    const file = path.join(dir, "fixture.bin");
    await writeFile(file, "disposable media fixture");
    try {
      const captured = await captureDurableMediaIntegrityEvidence(file, {
        hasAudio: true,
        toolVersionRunner: async () => "ffmpeg fixture",
        corruptionRunner: async () => {
          throw new Error("temporary tool failure");
        },
      });
      expect(captured.status).toBe("captured");
      if (!captured.record) throw new Error("missing fixture record");
      const legacy = {
        ...captured.record,
        contractVersion: "media-integrity-v1" as const,
        evidence: { ...captured.record.evidence, status: "healthy" as const },
      };
      expect(canReuseMediaIntegrityEvidence(legacy, legacy.source)).toBe(false);
      const instant = Date.parse(captured.record.capturedAt);
      expect(
        canReuseMediaIntegrityEvidence(captured.record, captured.record.source, instant + 3_599_999)
      ).toBe(true);
      expect(
        canReuseMediaIntegrityEvidence(captured.record, captured.record.source, instant + 3_600_000)
      ).toBe(false);
      expect(
        canReuseMediaIntegrityEvidence(
          captured.record,
          { ...captured.record.source, quickHash: "changed" },
          instant
        )
      ).toBe(false);

      for (const phase of ["version", "decode", "fingerprint"] as const) {
        const controller = new AbortController();
        const reason = new Error(`cancel ${phase}`);
        let fingerprintCalled = false;
        await expect(
          captureDurableMediaIntegrityEvidence(file, {
            hasAudio: true,
            signal: controller.signal,
            toolVersionRunner: async (signal) => {
              expect(signal).toBe(controller.signal);
              if (phase === "version") controller.abort(reason);
              return "ffmpeg fixture";
            },
            corruptionRunner: async (_file, signal) => {
              expect(signal).toBe(controller.signal);
              if (phase === "decode") controller.abort(reason);
              return { ok: true };
            },
            audioFingerprintRunner: async (_file, signal) => {
              expect(signal).toBe(controller.signal);
              fingerprintCalled = true;
              controller.abort(reason);
              return `SHA256=${"ab".repeat(32)}`;
            },
          })
        ).rejects.toBe(reason);
        expect(fingerprintCalled).toBe(phase === "fingerprint");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("records a normalized exact decoded-audio fingerprint after a healthy full decode", async () => {
    const evidence = await inspectMediaIntegrity("/fake/song.flac", {
      hasAudio: true,
      corruptionRunner: async () => ({ ok: true }),
      audioFingerprintRunner: async () => `SHA256=${"AB".repeat(32)}`,
    });
    expect(evidence.status).toBe("healthy");
    expect(evidence.corruptionChecked).toBe(true);
    expect(evidence.audioFingerprint).toMatchObject({
      status: "available",
      algorithm: "pcm-s16le-mono-16000-sha256",
      value: "ab".repeat(32),
    });
  });

  it("fails closed on full-decode corruption and skips fingerprinting", async () => {
    let fingerprintCalls = 0;
    const evidence = await inspectMediaIntegrity("/fake/broken.mkv", {
      hasAudio: true,
      corruptionRunner: async () => ({
        ok: false,
        failureKind: "decode_frame_errors", contentProtection: "clear",
        diagnostics: ["invalid NAL unit"],
      }),
      audioFingerprintRunner: async () => {
        fingerprintCalls += 1;
        return `SHA256=${"01".repeat(32)}`;
      },
    });
    expect(evidence.status).toBe("corrupt");
    expect(evidence.diagnostics).toEqual(["invalid NAL unit"]);
    expect(evidence.audioFingerprint.status).toBe("unavailable");
    expect(fingerprintCalls).toBe(0);
  });

  it("reports rejected known-audio containers without granting full-decode repair authority", async () => {
    for (const hasAudio of [true, false]) {
      let fingerprints = 0;
      const evidence = await inspectMediaIntegrity("/fake/malformed.media", {
        hasAudio,
        corruptionRunner: async () => ({ ok: false, failureKind: "unknown", probeFailure: "invalid_data", diagnostics: ["Native parser rejected invalid data"] }),
        audioFingerprintRunner: async () => { fingerprints++; return `SHA256=${"01".repeat(32)}`; },
      });
      expect(evidence.status).toBe(hasAudio ? "corrupt" : "unavailable");
      expect(evidence.corruptionChecked).toBe(hasAudio);
      expect(evidence.corruptionOutcome).toBeUndefined();
      expect(evidence.verifiedAudio).toBeUndefined();
      expect(fingerprints).toBe(0);
    }
  });

  it("distinguishes unavailable diagnostics from corrupt media", async () => {
    const evidence = await inspectMediaIntegrity("/fake/movie.mkv", {
      hasAudio: true,
      corruptionRunner: async () => {
        const error = new Error("spawn ffmpeg ENOENT") as Error & { code: string };
        error.code = "ENOENT";
        throw error;
      },
      audioFingerprintRunner: async () => null,
    });
    expect(evidence.status).toBe("unavailable");
    expect(evidence.corruptionChecked).toBe(false);
    expect(evidence.diagnostics.join(" ")).toMatch(/ENOENT/);
  });

  it("does not request an audio fingerprint for video without audio", async () => {
    let fingerprintCalls = 0;
    const evidence = await inspectMediaIntegrity("/fake/silent.mkv", {
      hasAudio: false,
      corruptionRunner: async () => ({ ok: true }),
      audioFingerprintRunner: async () => {
        fingerprintCalls += 1;
        return null;
      },
    });
    expect(evidence.status).toBe("healthy");
    expect(evidence.audioFingerprint.status).toBe("not_applicable");
    expect(fingerprintCalls).toBe(0);
  });
});

it("legacy custom false and operational native failures cannot authorize corrupt recycling", async () => {
  const legacy = await inspectMediaIntegrity("/fixture.flac", {
    hasAudio: false,
    corruptionRunner: async () => ({ ok: false, diagnostics: ["failure"] }),
  });
  expect(legacy.status).toBe("unavailable");
  expect(legacy.corruptionChecked).toBe(false);
});

it("only exact conclusive native outcomes survive operational overrides", async () => {
  const { isConclusiveDecodeFailure } = await import("./mediatruth.js");
  expect(isConclusiveDecodeFailure({ code: 69 })).toBe(true);
  for (const e of [
    { code: 1 },
    { code: 3199971767 },
    { code: 69, killed: true },
    { code: 69, signal: "SIGTERM" },
    { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" },
    { code: "ABORT_ERR" },
    { code: 69, name: "AbortError" },
  ])
    expect(isConclusiveDecodeFailure(e)).toBe(false);
});
