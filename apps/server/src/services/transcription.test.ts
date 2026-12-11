import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository } from "@mediarr/domain";
import type { HttpRequester } from "@mediarr/networking";
import { PodcastRepository, parsePodcastFeed } from "@mediarr/podcasts";
import { statIdentity } from "@mediarr/storage";
import { transcribeAudio, transcribePodcastEpisode, writeTranscriptionSettings } from "./transcription.js";
import { createRuntime } from "./runtime.js";

/** Master TODO 297 — optional Whisper transcripts, stored with provenance, off by default. */
const FEED = `<?xml version="1.0"?><rss version="2.0"><channel><title>Cast</title>
<item><title>Ep</title><guid>ep-1</guid><pubDate>Mon, 03 Mar 2024 10:00:00 GMT</pubDate><enclosure url="https://cast.example/ep1.mp3" length="10" type="audio/mpeg"/></item>
</channel></rss>`;

it("cancels an in-flight transcription upload and refuses an already cancelled upload", async () => {
  const audio = path.join(dir, "synthetic.ogg");
  await writeFile(audio, "synthetic audio");
  const controller = new AbortController(), reason = new Error("Synthetic transcription cancellation");
  let started!: () => void;
  const reachedProvider = new Promise<void>((resolve) => { started = resolve; });
  const request = vi.fn<HttpRequester["request"]>(async (_url, options) => {
    expect(options?.signal).toBe(controller.signal);
    started();
    return new Promise((_resolve, reject) => {
      options!.signal!.addEventListener("abort", () => reject(options!.signal!.reason), { once: true });
    });
  });
  const invoke = () => transcribeAudio({ request }, { endpoint: "https://synthetic.invalid", model: "fixture" }, audio,
    { signal: controller.signal });
  const result = invoke();
  await reachedProvider;
  controller.abort(reason);
  await expect(result).rejects.toBe(reason);
  await expect(invoke()).rejects.toBe(reason);
  expect(request).toHaveBeenCalledTimes(1);
});

it("refuses a subtitle transcription source that escapes the library through a directory link before ffmpeg runs", async () => {
  const movie = path.join(dir, "movies"), series = path.join(dir, "series"), outside = path.join(dir, "outside");
  await Promise.all([mkdir(movie), mkdir(series), mkdir(outside)]);
  await writeFile(path.join(outside, "private.mkv"), "synthetic private media");
  const alias = path.join(movie, "escape");
  await symlink(outside, alias, process.platform === "win32" ? "junction" : "dir");
  const mediaPath = path.join(alias, "private.mkv");
  const asset = await new FileAssetRepository(ctx.handle.db).upsertByPath({ path: mediaPath, ...(await statIdentity(mediaPath)) });
  const ffmpeg = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));
  const runtime = createRuntime(ctx.handle.db, { dataDir: path.join(dir, "appdata"), libraryRoots: { movie, series },
    audiobookFfmpeg: ffmpeg, pollMs: 10 });
  try {
    await writeTranscriptionSettings(ctx.handle.db, { endpoint: "https://synthetic.invalid", model: "fixture" });
    await ctx.handle.db.updateTable("app_settings").set({ value: "0" }).where("key", "=", "runtime.denyAllSideEffects").execute();
    const job = await runtime.engine.enqueue("subtitles.transcribe", { mediaFileAssetId: asset.id, language: "en" }, { maxAttempts: 1 });
    await runtime.engine.start();
    await vi.waitFor(async () => {
      const row = await ctx.handle.db.selectFrom("jobs").select(["status", "error"]).where("id", "=", job).executeTakeFirstOrThrow();
      expect(row).toMatchObject({ status: "failed", error: expect.stringMatching(/selected registered root|outside/) });
    }, { timeout: 5000 });
    expect(ffmpeg).not.toHaveBeenCalled();
  } finally { await runtime.stop(); }
});

let ctx: TestDbContext;
let dir: string;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  dir = await mkdtemp(path.join(tmpdir(), "mediarr-transcribe-"));
});
afterEach(async () => {
  await ctx.cleanup();
  await rm(dir, { recursive: true, force: true });
});

it("sends the episode audio only once a service is configured and stores the WebVTT", async () => {
  const db = ctx.handle.db;
  const root = path.join(dir, "podcasts");
  await mkdir(root);
  const repo = new PodcastRepository(db);
  const feed = parsePodcastFeed(FEED);
  const show = await repo.createShow({ feedUrl: "https://cast.example/feed.xml", meta: feed.show });
  const episodeId = await repo.upsertEpisode(show, feed.episodes[0]!);
  const audio = path.join(root, "ep1.mp3");
  await writeFile(audio, "synthetic audio");
  const file = await new FileAssetRepository(db).upsertByPath({
    path: audio,
    ...(await statIdentity(audio)),
  });
  await repo.linkEpisodeFile(episodeId, file.id);

  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const http: HttpRequester = {
    request: async (url, options) => {
      calls.push({
        url: String(url),
        headers: options?.headers ?? {},
        body: String(options?.body ?? ""),
      });
      const vtt = "WEBVTT\n\n00:00.000 --> 00:02.000\nHello there\n";
      return {
        statusCode: 200,
        headers: {},
        body: Buffer.from(vtt),
        url: String(url),
        text: () => vtt,
        json: () => null,
      };
    },
  };
  // nothing configured: nothing is sent
  expect(await transcribePodcastEpisode({ db, http, episodeId, podcastRoot: root })).toMatchObject({
    status: "skipped",
  });
  expect(calls).toHaveLength(0);

  await writeTranscriptionSettings(db, { endpoint: "http://whisper.lan:8000", model: "large-v3" });
  expect(
    await transcribePodcastEpisode({ db, http, episodeId, podcastRoot: root, apiKey: "k" })
  ).toEqual({ status: "stored" });
  expect(calls[0]!.url).toBe("http://whisper.lan:8000/v1/audio/transcriptions");
  expect(calls[0]!.headers.authorization).toBe("Bearer k");
  expect(calls[0]!.body).toContain('name="response_format"\r\n\r\nvtt');
  expect(calls[0]!.body).toContain("synthetic audio");
  const stored = await db.selectFrom("media_transcripts").selectAll().executeTakeFirstOrThrow();
  expect(stored).toMatchObject({
    resource_ref: `podcast-episode:${episodeId}`,
    service: "whisper.lan:8000",
    model: "large-v3",
    file_asset_id: file.id,
  });
  expect(stored.content).toContain("Hello there");

  // a file outside the podcast library is never sent
  expect(
    await transcribePodcastEpisode({ db, http, episodeId, podcastRoot: path.join(dir, "other") })
  ).toMatchObject({ status: "skipped" });
  expect(calls).toHaveLength(1);
});
