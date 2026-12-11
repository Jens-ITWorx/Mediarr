import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import type * as ChildProcess from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, MusicRepository } from "@mediarr/domain";
import type { HttpRequester } from "@mediarr/networking";
import { statIdentity } from "@mediarr/storage";
import { ChromaprintProvider, verifyTrackFingerprint } from "./fingerprint.js";

const { nativeProcess } = vi.hoisted(() => ({ nativeProcess: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof ChildProcess>();
  const { promisify } = await import("node:util");
  return {
    ...original,
    execFile: Object.assign(() => undefined, { [promisify.custom]: nativeProcess }),
  };
});

/** Master TODO 149 — optional, review-only fingerprint verification. */
let ctx: TestDbContext;
let dir: string;
beforeEach(async () => {
  nativeProcess.mockReset();
  ctx = await createSqliteTestDb();
  dir = await mkdtemp(path.join(tmpdir(), "mediarr-fp-"));
});
afterEach(async () => {
  await ctx.cleanup();
  await rm(dir, { recursive: true, force: true });
});

function acoustid(recordings: { id: string; score: number }[], sent: string[]): HttpRequester {
  return {
    request: async (_url, options) => {
      sent.push(String(options?.body ?? ""));
      const body = Buffer.from(
        JSON.stringify({
          status: "ok",
          results: recordings.map((r) => ({ score: r.score, recordings: [{ id: r.id }] })),
        })
      );
      return {
        statusCode: 200,
        headers: {},
        body,
        url: "",
        text: () => body.toString(),
        json: () => JSON.parse(body.toString()),
      };
    },
  };
}

it("reports match, mismatch and missing evidence without changing anything", async () => {
  const db = ctx.handle.db;
  const root = path.join(dir, "music");
  await mkdir(root);
  const music = new MusicRepository(db);
  const artist = await music.createArtist({ name: "Fixture" });
  const album = await music.addAlbum(artist, {
    title: "A",
    tracks: [
      { disc: 1, track: 1, title: "One" },
      { disc: 1, track: 2, title: "Two" },
    ],
  });
  const [one, two] = album.trackIds as [string, string];
  await db
    .updateTable("tracks")
    .set({ recording_external_id: "rec-1" })
    .where("id", "=", one)
    .execute();
  const filePath = path.join(root, "01.flac");
  await writeFile(filePath, "synthetic");
  const file = await new FileAssetRepository(db).upsertByPath({
    path: filePath,
    ...(await statIdentity(filePath)),
  });
  await music.mapFileToTracks(file.id, [one]);

  const runner = async () => JSON.stringify({ duration: 181.4, fingerprint: "AQADtFmUaEmSRUmS" });
  const sent: string[] = [];
  const key = async () => "app-key";
  const matching = new ChromaprintProvider(
    acoustid([{ id: "rec-1", score: 0.95 }], sent),
    key,
    runner
  );
  expect(
    (await verifyTrackFingerprint(db, { trackId: one, musicRoot: root, provider: matching }))
      .verdict
  ).toBe("match");
  expect(sent[0]).toContain("duration=181");
  expect(sent[0]).toContain("meta=recordingids");

  const other = new ChromaprintProvider(
    acoustid(
      [
        { id: "rec-9", score: 0.9 },
        { id: "rec-1", score: 0.3 },
      ],
      []
    ),
    key,
    runner
  );
  const mismatch = await verifyTrackFingerprint(db, {
    trackId: one,
    musicRoot: root,
    provider: other,
  });
  expect(mismatch.verdict).toBe("mismatch"); // a low-score hit is not evidence
  expect(mismatch.candidates).toEqual([{ recordingId: "rec-9", score: 0.9 }]);

  expect(
    (await verifyTrackFingerprint(db, { trackId: two, musicRoot: root, provider: matching }))
      .verdict
  ).toBe("no-file");
  expect(
    (
      await verifyTrackFingerprint(db, {
        trackId: one,
        musicRoot: path.join(dir, "elsewhere"),
        provider: matching,
      })
    ).verdict
  ).toBe("outside-library");

  const unconfigured = new ChromaprintProvider(acoustid([], []), async () => null, runner);
  await expect(unconfigured.lookup("AQADtFmUaEmSRUmS", 10)).rejects.toThrow(/not configured/);
});

it("measures locally with the shipped tools and full duration without credentials or HTTP", async () => {
  const request = vi.fn();
  const apiKey = vi.fn();
  const provider = new ChromaprintProvider({ request } as unknown as HttpRequester, apiKey);
  nativeProcess
    .mockResolvedValueOnce({
      stdout: JSON.stringify({
        streams: [{ codec_name: "pcm_s16le", duration: "180.125" }],
        format: { duration: "200.000" },
      }),
    })
    .mockResolvedValueOnce({ stdout: "AQADtFmUaEmSRUmS\n" });
  await expect(provider.measure("/private/long-track.wav")).resolves.toEqual({
    fingerprint: "AQADtFmUaEmSRUmS",
    durationSeconds: 180,
  });
  expect(request).not.toHaveBeenCalled();
  expect(apiKey).not.toHaveBeenCalled();
});

it("uses container duration only when the sole audio stream has no duration", async () => {
  nativeProcess
    .mockResolvedValueOnce({
      stdout: JSON.stringify({ streams: [{ codec_name: "flac" }], format: { duration: "240.8" } }),
    })
    .mockResolvedValueOnce({ stdout: "AQADtFmUaEmSRUmS" });
  const provider = new ChromaprintProvider({} as HttpRequester, async () => null);
  await expect(provider.measure("/private/track.flac")).resolves.toEqual({
    fingerprint: "AQADtFmUaEmSRUmS",
    durationSeconds: 241,
  });
});

it.each([
  { streams: [], format: { duration: "30" } },
  { streams: [{ codec_name: "unknown", duration: "30" }] },
  {
    streams: [
      { codec_name: "pcm_s16le", duration: "30" },
      { codec_name: "aac", duration: "30" },
    ],
  },
  ...[null, "", "N/A", "NaN", "Infinity", "-1", "0", "31536001"].map((duration) => ({
    streams: [{ codec_name: "pcm_s16le", duration }],
    format: { duration: duration === "N/A" ? "N/A" : "30" },
  })),
])("refuses unavailable or invalid audio evidence before fingerprinting (%j)", async (probe) => {
  nativeProcess.mockResolvedValueOnce({ stdout: JSON.stringify(probe) });
  const provider = new ChromaprintProvider({} as HttpRequester, async () => null);
  await expect(provider.measure("/private/track.wav")).rejects.toThrow(/audio|duration/i);
  expect(nativeProcess).toHaveBeenCalledTimes(1);
});

it.each([null, false, "", "NaN", -1, 0, 31536001])(
  "refuses invalid injected duration %j instead of inventing one",
  async (duration) => {
    const provider = new ChromaprintProvider(
      {} as HttpRequester,
      async () => null,
      async () => JSON.stringify({ duration, fingerprint: "AQADtFmUaEmSRUmS" })
    );
    await expect(provider.measure("/private/track.wav")).rejects.toThrow(/duration/i);
  }
);

it.each(["not-json", "null", "[]", "42"])(
  "refuses malformed measurement %j clearly",
  async (result) => {
    const provider = new ChromaprintProvider(
      {} as HttpRequester,
      async () => null,
      async () => result
    );
    await expect(provider.measure("/private/track.wav")).rejects.toThrow(/invalid measurement/);
  }
);

it("does not publish a fingerprint when a native tool fails", async () => {
  nativeProcess.mockRejectedValueOnce(new Error("audio decoding failed"));
  const provider = new ChromaprintProvider({} as HttpRequester, async () => null);
  await expect(provider.measure("/private/corrupt.wav")).rejects.toThrow("audio decoding failed");
  expect(nativeProcess).toHaveBeenCalledTimes(1);
});

it.each(["", "AQAAAA", "not valid base64!"])(
  "refuses unusable native fingerprint %j",
  async (fingerprint) => {
    nativeProcess
      .mockResolvedValueOnce({
        stdout: JSON.stringify({ streams: [{ codec_name: "pcm_s16le", duration: "30" }] }),
      })
      .mockResolvedValueOnce({ stdout: fingerprint });
    const provider = new ChromaprintProvider({} as HttpRequester, async () => null);
    await expect(provider.measure("/private/track.wav")).rejects.toThrow(/no fingerprint/);
  }
);
