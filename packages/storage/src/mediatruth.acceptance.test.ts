import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inspectMediaIntegrity, defaultMediaCorruptionRunner } from "./mediatruth.js";

const execFileAsync = promisify(execFile);
const acceptanceEnabled = process.env.MEDIARR_MEDIA_TRUTH_ACCEPTANCE === "1";
const acceptance = acceptanceEnabled ? describe : describe.skip;

let fixtureDir = "";
let healthyAudioPath = "";
let corruptPath = "";
let truncatedPath = "";
let noAudioPath = "";

async function runFfmpeg(args: string[]): Promise<void> {
  await execFileAsync("ffmpeg", ["-nostdin", "-v", "error", "-y", ...args], {
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  });
}

async function sha256(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

async function expectReadOnly<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const before = await sha256(path);
  const result = await operation();
  expect(await sha256(path)).toBe(before);
  return result;
}

acceptance("Media Truth real-byte ffmpeg acceptance", () => {
  beforeAll(async () => {
    fixtureDir = await mkdtemp(join(tmpdir(), "mediarr-media-truth-"));
    healthyAudioPath = join(fixtureDir, "healthy.wav");
    corruptPath = join(fixtureDir, "corrupt.media");
    truncatedPath = join(fixtureDir, "truncated.mp4");
    noAudioPath = join(fixtureDir, "silent.mkv");

    await runFfmpeg([
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=997:sample_rate=48000:duration=0.25",
      "-c:a",
      "pcm_s16le",
      healthyAudioPath,
    ]);
    await runFfmpeg([
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=32x32:r=1:d=1",
      "-an",
      "-c:v",
      "ffv1",
      noAudioPath,
    ]);

    const completeMp4Path = join(fixtureDir, "complete.mp4");
    await runFfmpeg([
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=32x32:r=5:d=1",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=16000:duration=1",
      "-shortest",
      "-c:v",
      "mpeg4",
      "-c:a",
      "aac",
      "-movflags",
      "+faststart",
      completeMp4Path,
    ]);
    const completeMp4 = await readFile(completeMp4Path);
    expect(completeMp4.byteLength).toBeGreaterThan(64);
    await writeFile(truncatedPath, completeMp4.subarray(0, 32));
    await writeFile(corruptPath, Buffer.from("not-a-media-container\n", "utf8"));
  }, 30_000);

  afterAll(async () => {
    if (!fixtureDir) return;
    const resolved = path.resolve(fixtureDir);
    if (path.dirname(resolved) !== path.resolve(tmpdir()) || !path.basename(resolved).startsWith("mediarr-media-truth-"))
      throw new Error("Refuse cleanup outside the owned fixture directory");
    await rm(resolved, { recursive: true, force: true });
  });

  it("fully decodes healthy bytes and returns a stable normalized audio SHA-256", async () => {
    const first = await expectReadOnly(healthyAudioPath, () =>
      inspectMediaIntegrity(healthyAudioPath, { hasAudio: true })
    );
    const second = await expectReadOnly(healthyAudioPath, () =>
      inspectMediaIntegrity(healthyAudioPath, { hasAudio: true })
    );

    expect(first.status).toBe("healthy");
    expect(first.corruptionChecked).toBe(true);
    expect(first.audioFingerprint).toMatchObject({
      status: "available",
      algorithm: "pcm-s16le-mono-16000-sha256",
    });
    expect(first.audioFingerprint.value).toMatch(/^[a-f0-9]{64}$/);
    expect(second.audioFingerprint.value).toBe(first.audioFingerprint.value);
  }, 30_000);

  it.each([
    ["mp3", "libmp3lame", "mp3", "mp3"],
    ["aac", "aac", "aac", "aac"],
    ["opus", "libopus", "ogg", "opus"],
    ["ogg", "libvorbis", "ogg", "vorbis"],
    ["m4a", "aac", "mov,mp4,m4a,3gp,3g2,mj2", "aac"],
    ["m4a", "alac", "mov,mp4,m4a,3gp,3g2,mj2", "alac"],
  ])("positively probes native %s/%s without granting healthy bytes corruption authority", async (extension, encoder, container, codec) => {
    const file = join(fixtureDir, `healthy-${encoder}.${extension}`);
    await runFfmpeg(["-f", "lavfi", "-i", "sine=frequency=997:sample_rate=48000:duration=0.25", "-c:a", encoder, file]);
    const result = await expectReadOnly(file, () => defaultMediaCorruptionRunner(file));
    expect(result).toMatchObject({ ok: true, verifiedAudio: { container, codec } });
    expect(result.failureKind).toBeUndefined();
  }, 30_000);

  it.each([
    ["invalid container bytes", () => corruptPath],
    ["truncated real MP4 bytes", () => truncatedPath],
  ])("fails closed for %s without mutating the source", async (_label, getPath) => {
    const path = getPath();
    const evidence = await expectReadOnly(path, () =>
      inspectMediaIntegrity(path, { hasAudio: true })
    );

    expect(evidence.status).toBe("corrupt");
    expect(evidence.corruptionChecked).toBe(true);
    expect(evidence.audioFingerprint.status).toBe("unavailable");
    expect(evidence.diagnostics.length).toBeGreaterThan(0);
  }, 30_000);

  it("fully decodes video without audio and marks fingerprinting not applicable", async () => {
    const evidence = await expectReadOnly(noAudioPath, () =>
      inspectMediaIntegrity(noAudioPath, { hasAudio: false })
    );

    expect(evidence.status).toBe("healthy");
    expect(evidence.corruptionChecked).toBe(true);
    expect(evidence.audioFingerprint).toMatchObject({
      status: "not_applicable",
      value: null,
    });
  }, 30_000);
});

it.skipIf(process.env.MEDIARR_MEDIA_TRUTH_ACCEPTANCE !== "1")(
  "holds healthy owned CENC audio without its key as unavailable rather than verified corruption",
  async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "mediarr-owned-protection-probe-"));
    const clear = path.join(directory, "clear.m4a");
    const encrypted = path.join(directory, "protected.m4a");
    // Public, disposable fixture values; no provider key or protected owner media is used.
    const key = "12345678123456781234567812345678";
    const kid = "0123456789abcdef0123456789abcdef";
    const options = { timeout: 30_000, maxBuffer: 1024 * 1024 };
    try {
      await execFileAsync(
        "ffmpeg",
        [
          "-nostdin",
          "-v",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:sample_rate=44100:duration=0.25",
          "-map",
          "0:a:0",
          "-c:a",
          "aac",
          "-b:a",
          "128k",
          "-f",
          "mp4",
          clear,
        ],
        options
      );
      await execFileAsync(
        "ffmpeg",
        [
          "-nostdin",
          "-v",
          "error",
          "-y",
          "-i",
          clear,
          "-map",
          "0:a:0",
          "-c",
          "copy",
          "-encryption_scheme",
          "cenc-aes-ctr",
          "-encryption_key",
          key,
          "-encryption_kid",
          kid,
          "-f",
          "mp4",
          encrypted,
        ],
        options
      );
      // Prove that these encrypted bytes are healthy with their owned fixture key.
      await execFileAsync(
        "ffmpeg",
        [
          "-nostdin",
          "-v",
          "error",
          "-max_error_rate",
          "0",
          "-err_detect",
          "crccheck+explode",
          "-decryption_key",
          key,
          "-i",
          encrypted,
          "-map",
          "0:v?",
          "-map",
          "0:a?",
          "-f",
          "null",
          "-",
        ],
        options
      );
      const result = await defaultMediaCorruptionRunner(encrypted);
      expect(result.ok).toBe(false);
      expect(result.failureKind).toBe("unknown");
      expect(result.contentProtection).toBe("encrypted");
      expect((await defaultMediaCorruptionRunner(clear)).ok).toBe(true);
    } finally {
      if (
        path.dirname(path.resolve(directory)) !== path.resolve(tmpdir()) ||
        !path.basename(directory).startsWith("mediarr-owned-protection-probe-")
      )
        throw new Error("Unexpected diagnostic cleanup target");
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it.skipIf(!acceptanceEnabled)(
  "streams complete protection evidence beyond the old output cap for owned MPEG-TS",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "mediarr-protection-stream-"));
    const file = join(directory, "clear.ts");
    try {
      await runFfmpeg([
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=48000:duration=600",
        "-c:a",
        "mp2",
        "-b:a",
        "64k",
        // Emit one audio frame per PES rather than relying on version-dependent default
        // grouping. Each real packet then carries MPEG-TS side data in the flat probe.
        "-pes_payload_size",
        "1",
        "-f",
        "mpegts",
        file,
      ]);
      const probe = await execFileAsync(
        "ffprobe",
        [
          "-v",
          "error",
          "-show_packets",
          "-show_entries",
          "packet=:packet_tags=:packet_side_data=side_data_type",
          "-of",
          "flat",
          file,
        ],
        { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }
      );
      expect(Buffer.byteLength(probe.stdout)).toBeGreaterThan(1024 * 1024);
      const result = await expectReadOnly(file, () => defaultMediaCorruptionRunner(file));
      expect(result).toMatchObject({ ok: true, contentProtection: "clear" });
    } finally {
      const resolved = path.resolve(directory);
      if (
        path.dirname(resolved) !== path.resolve(tmpdir()) ||
        !path.basename(resolved).startsWith("mediarr-protection-stream-")
      )
        throw new Error("Refuse cleanup outside the owned streaming fixture directory");
      await rm(resolved, { recursive: true, force: true });
    }
  },
  30_000
);
