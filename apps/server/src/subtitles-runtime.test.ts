import fsp from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { syntheticPgs } from "@mediarr/subtitles/testing";
import { createRuntime, type Runtime } from "./services/runtime.js";

describe("subtitle transformation jobs", () => {
  let ctx: TestDbContext;
  let runtime: Runtime;
  let root: string;
  let mediaPath: string;
  let mediaFileAssetId: string;
  let externalId: string;
  let embeddedId: string;
  let ffmpegCalls: string[][];
  const testSubtitleAdapter = {
    key: "fixture-subtitles",
    search: vi.fn(async () => [
      {
        language: "en",
        forced: false,
        hearingImpaired: false,
        releaseName: "Show",
        format: "srt",
        hashMatch: true,
        downloadRef: "fixture-ref",
      },
    ]),
    download: vi.fn(async () =>
      new TextEncoder().encode("1\n00:00:01,000 --> 00:00:02,000\nManual\n")
    ),
  };

  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    root = mkdtempSync(path.join(tmpdir(), "mediarr-subtitle-runtime-"));
    mediaPath = path.join(root, "Show.mkv");
    const subtitlePath = path.join(root, "Show.en.srt");
    await fsp.writeFile(mediaPath, "media");
    await fsp.writeFile(subtitlePath, "1\n00:00:01,000 --> 00:00:02,000\nHello\n");
    const now = nowIso();
    mediaFileAssetId = randomUUID();
    await ctx.handle.db
      .insertInto("file_assets")
      .values({
        id: mediaFileAssetId,
        path: mediaPath,
        size_bytes: 5,
        mtime: null,
        media_info: null,
        discovered_at: now,
        verified_at: null,
        missing_since: null,
        created_at: now,
        updated_at: now,
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
      })
      .execute();
    externalId = randomUUID();
    embeddedId = randomUUID();
    await ctx.handle.db
      .insertInto("subtitle_artifacts")
      .values([
        {
          id: externalId,
          media_file_asset_id: mediaFileAssetId,
          language: "en",
          forced: 0,
          hearing_impaired: 0,
          kind: "external",
          origin: "original",
          parent_artifact_id: null,
          path: subtitlePath,
          stream_index: null,
          provider: null,
          score: 80,
          format: "srt",
          superseded_at: null,
          created_at: now,
        },
        {
          id: embeddedId,
          media_file_asset_id: mediaFileAssetId,
          language: "nl",
          forced: 0,
          hearing_impaired: 0,
          kind: "embedded",
          origin: "original",
          parent_artifact_id: null,
          path: null,
          stream_index: 3,
          provider: null,
          score: null,
          format: null,
          superseded_at: null,
          created_at: now,
        },
      ])
      .execute();
    ffmpegCalls = [];
    runtime = createRuntime(ctx.handle.db, {
      pollMs: 10,
      dataDir: root,
      appConfig: { allowPrivateHosts: ["127.0.0.1"] },
      audiobookFfmpeg: async (args) => {
        ffmpegCalls.push(args);
        const out = args.at(-1)!;
        if (out.endsWith(".sup"))
          await fsp.writeFile(out, syntheticPgs([{ startMs: 1000, endMs: 2500 }]));
        else await fsp.writeFile(out, "1\n00:00:01,000 --> 00:00:02,000\nUitgepakt\n");
        return { stdout: "", stderr: "", code: 0 };
      },
      subtitleOcr: async (_image, language) => `Herkend (${language})`,
      testSubtitleAdapter,
    });
  });

  afterEach(async () => {
    await runtime.stop();
    await ctx.cleanup();
    rmSync(root, { recursive: true, force: true });
    testSubtitleAdapter.search.mockClear();
    testSubtitleAdapter.download.mockClear();
  });

  it("executes sync and extract through durable jobs with source-preserving lineage", async () => {
    const syncJob = await runtime.engine.enqueue("subtitles.sync", {
      artifactId: externalId,
      offsetMs: 1500,
    });
    const extractJob = await runtime.engine.enqueue("subtitles.extract", {
      artifactId: embeddedId,
    });
    await runtime.start();
    await new Promise<void>((resolve, reject) => {
      // Extraction spawns a real media tool; the full parallel suite can starve it past 10s.
      const deadline = Date.now() + 60_000;
      const poll = async () => {
        const jobs = await Promise.all([
          runtime.engine.get(syncJob),
          runtime.engine.get(extractJob),
        ]);
        if (jobs.every((job) => job?.status === "succeeded")) {
          resolve();
          return;
        }
        if (jobs.some((job) => job?.status === "failed")) {
          reject(new Error(JSON.stringify(jobs)));
          return;
        }
        if (Date.now() >= deadline) {
          reject(new Error(`subtitle jobs timed out: ${JSON.stringify(jobs)}`));
          return;
        }
        setTimeout(() => void poll(), 20);
      };
      void poll();
    });
    const rows = await ctx.handle.db
      .selectFrom("subtitle_artifacts")
      .selectAll()
      .where("superseded_at", "is", null)
      .execute();
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ origin: "synced", parent_artifact_id: externalId }),
        expect.objectContaining({ origin: "extracted", parent_artifact_id: embeddedId }),
      ])
    );
    expect(await fsp.readFile(path.join(root, "Show.en.srt"), "utf8")).toContain("00:00:01,000");
    expect(await fsp.readFile(path.join(root, "Show.en.synced-plus1500ms.srt"), "utf8")).toContain(
      "00:00:02,500"
    );
    expect(await fsp.readFile(path.join(root, "Show.nl.extracted.srt"), "utf8")).toContain(
      "Uitgepakt"
    );
    const events = await ctx.handle.db.selectFrom("events").select("type").execute();
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(["subtitle.synchronized", "subtitle.extracted"])
    );
    // stream_index counts subtitle streams, so ffmpeg must select the 4th subtitle, not stream 3
    const extraction = ffmpegCalls.find((args) => args.includes("srt"))!;
    expect(extraction[extraction.indexOf("-map") + 1]).toBe("0:s:3");
  }, 90_000);

  it("converts an embedded PGS stream with OCR through the same durable job (TODO 184)", async () => {
    await ctx.handle.db
      .updateTable("file_assets")
      .set({
        media_info: JSON.stringify({
          container: "matroska",
          durationSeconds: 100,
          video: null,
          audio: [],
          subtitles: [{ language: "nl", forced: false, hearingImpaired: false, codec: "hdmv_pgs_subtitle" }],
          bitrate: null,
          analyzedAt: nowIso(),
        }),
      })
      .where("id", "=", mediaFileAssetId)
      .execute();
    await ctx.handle.db
      .updateTable("subtitle_artifacts")
      .set({ format: "bitmap", stream_index: 0 })
      .where("id", "=", embeddedId)
      .execute();
    const job = await runtime.engine.enqueue("subtitles.extract", { artifactId: embeddedId });
    await runtime.start();
    const deadline = Date.now() + 60_000;
    let status: string | undefined;
    while (Date.now() < deadline) {
      status = (await runtime.engine.get(job))?.status;
      if (status === "succeeded" || status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(status).toBe("succeeded");
    const copy = ffmpegCalls.find((args) => args.at(-1)!.endsWith(".sup"))!;
    const at = copy.indexOf("-map");
    expect(copy.slice(at, at + 4)).toEqual(["-map", "0:s:0", "-c:s", "copy"]);
    const created = await ctx.handle.db
      .selectFrom("subtitle_artifacts")
      .selectAll()
      .where("origin", "=", "ocr")
      .executeTakeFirstOrThrow();
    expect(created).toMatchObject({ parent_artifact_id: embeddedId, provider: "tesseract", language: "nl" });
    expect(await fsp.readFile(path.join(root, "Show.nl.ocr.srt"), "utf8")).toBe(
      "1\n00:00:01,000 --> 00:00:02,500\nHerkend (nld)\n"
    );
  }, 90_000);

  it("re-searches and rebinds a manual provider candidate before durable placement", async () => {
    // Caller hashes are not measured evidence: the server strips this claim before re-search.
    // The current name/priority score of 70 may replace a weaker score-60 subtitle only.
    const query = { mediaTitle: "Show", fileHash: "0123456789abcdef" };
    const mediaBefore = await fsp.readFile(mediaPath);
    await ctx.handle.db.updateTable("subtitle_artifacts").set({ score: 60 }).where("id", "=", externalId).execute();
    expect((await ctx.handle.db.selectFrom("subtitle_artifacts").select("score").where("id", "=", externalId).executeTakeFirstOrThrow()).score).toBe(60);
    const jobId = await runtime.engine.enqueue("subtitles.place", {
      mediaFileAssetId,
      requirement: {
        language: "en",
        forced: "no",
        hearingImpaired: "no",
        minScore: 0,
        cutoffScore: 200,
      },
      query,
      candidate: { provider: "fixture-subtitles", downloadRef: "fixture-ref" },
    });
    await runtime.start();
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 10_000;
      const poll = async () => {
        const job = await runtime.engine.get(jobId);
        if (job?.status === "succeeded") {
          resolve();
          return;
        }
        if (job?.status === "failed") {
          reject(new Error(JSON.stringify(job)));
          return;
        }
        if (Date.now() >= deadline) {
          reject(new Error(`subtitle placement timed out: ${JSON.stringify(job)}`));
          return;
        }
        setTimeout(() => void poll(), 20);
      };
      void poll();
    });
    expect(testSubtitleAdapter.search).toHaveBeenCalledTimes(1);
    expect(testSubtitleAdapter.search).toHaveBeenCalledWith({ mediaTitle: "Show", languages: ["en"] });
    expect(testSubtitleAdapter.download).toHaveBeenCalledWith("fixture-ref");
    expect(await fsp.readFile(path.join(root, "Show.en.srt"), "utf8")).toContain("Manual");
    const active = await ctx.handle.db
      .selectFrom("subtitle_artifacts")
      .selectAll()
      .where("superseded_at", "is", null)
      .where("origin", "=", "downloaded")
      .executeTakeFirst();
    expect(active).toMatchObject({
      media_file_asset_id: mediaFileAssetId,
      language: "en",
      provider: "fixture-subtitles",
      format: "srt",
      score: 70,
    });
    const previous = await ctx.handle.db.selectFrom("subtitle_artifacts").select(["score", "superseded_at"]).where("id", "=", externalId).executeTakeFirstOrThrow();
    expect(previous.score).toBe(60);
    expect(previous.superseded_at).not.toBeNull();
    expect(await fsp.readFile(mediaPath)).toEqual(mediaBefore);
    const events = await ctx.handle.db.selectFrom("events").select("type").execute();
    expect(events.map((event) => event.type)).toContain("subtitle.placed");
  });

  it("does not mark a translation endpoint unhealthy when a local source check fails before egress", async () => {
    const providerId = randomUUID();
    const providerConfigRevision = randomUUID();
    const missingArtifactId = randomUUID();
    const now = nowIso();
    await ctx.handle.db
      .insertInto("subtitle_translation_providers")
      .values({
        id: providerId,
        name: "Never contacted",
        kind: "libretranslate",
        config_revision: providerConfigRevision,
        settings: JSON.stringify({ baseUrl: "https://translate.example.test" }),
        enabled: 1,
        priority: 0,
        last_health: null,
        last_health_at: null,
        last_success_at: null,
        last_failure_at: null,
        last_error: null,
        consecutive_failures: 0,
        created_at: now,
        updated_at: now,
      })
      .execute();
    await ctx.handle.db
      .insertInto("subtitle_artifacts")
      .values({
        id: missingArtifactId,
        media_file_asset_id: mediaFileAssetId,
        language: "en",
        forced: 0,
        hearing_impaired: 0,
        kind: "external",
        origin: "original",
        parent_artifact_id: null,
        path: path.join(root, "missing.en.srt"),
        stream_index: null,
        provider: null,
        score: null,
        format: "srt",
        superseded_at: null,
        created_at: now,
      })
      .execute();

    const jobId = await runtime.engine.enqueue(
      "subtitles.translate",
      { artifactId: missingArtifactId, targetLanguage: "nl", providerId, providerConfigRevision },
      { maxAttempts: 1 }
    );
    await runtime.start();
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 10_000;
      const poll = async () => {
        const job = await runtime.engine.get(jobId);
        if (job?.status === "failed") {
          resolve();
          return;
        }
        if (Date.now() >= deadline) {
          reject(new Error(`local source failure timed out: ${JSON.stringify(job)}`));
          return;
        }
        setTimeout(() => void poll(), 20);
      };
      void poll();
    });
    const health = await ctx.handle.db
      .selectFrom("subtitle_translation_providers")
      .select(["last_health", "last_failure_at", "consecutive_failures"])
      .where("id", "=", providerId)
      .executeTakeFirstOrThrow();
    expect(health).toMatchObject({
      last_health: null,
      last_failure_at: null,
      consecutive_failures: 0,
    });
  });

  it("fails a queued translation if its pinned provider configuration changes before egress", async () => {
    const providerId = randomUUID();
    const queuedConfigRevision = randomUUID();
    const now = nowIso();
    await ctx.handle.db
      .insertInto("subtitle_translation_providers")
      .values({
        id: providerId,
        name: "Configuration pin fixture",
        kind: "libretranslate",
        config_revision: queuedConfigRevision,
        settings: JSON.stringify({ baseUrl: "https://translate.example.test" }),
        enabled: 1,
        priority: 0,
        last_health: null,
        last_health_at: null,
        last_success_at: null,
        last_failure_at: null,
        last_error: null,
        consecutive_failures: 0,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const jobId = await runtime.engine.enqueue(
      "subtitles.translate",
      {
        artifactId: externalId,
        targetLanguage: "nl",
        providerId,
        providerConfigRevision: queuedConfigRevision,
      },
      { maxAttempts: 1 }
    );
    await runtime.subtitleTranslation.update(providerId, { priority: 1 });
    await runtime.start();
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 10_000;
      const poll = async () => {
        const job = await runtime.engine.get(jobId);
        if (job?.status === "failed") {
          resolve();
          return;
        }
        if (Date.now() >= deadline) {
          reject(new Error(`provider configuration pin timed out: ${JSON.stringify(job)}`));
          return;
        }
        setTimeout(() => void poll(), 20);
      };
      void poll();
    });
    const health = await ctx.handle.db
      .selectFrom("subtitle_translation_providers")
      .select(["last_health", "last_failure_at", "consecutive_failures"])
      .where("id", "=", providerId)
      .executeTakeFirstOrThrow();
    expect(health).toMatchObject({
      last_health: null,
      last_failure_at: null,
      consecutive_failures: 0,
    });
  });

  it("runs a configured provider-backed translation as a durable, source-preserving job", async () => {
    let server: Server | null = null;
    let received: Record<string, unknown> | null = null;
    try {
      server = createServer(async (request, response) => {
        if (request.method !== "POST" || request.url !== "/translate") {
          response.writeHead(404).end();
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        received = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ translatedText: ["Hallo"] }));
      });
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const providerId = randomUUID();
      const providerConfigRevision = randomUUID();
      const now = nowIso();
      await ctx.handle.db
        .insertInto("subtitle_translation_providers")
        .values({
          id: providerId,
          name: "Fixture LibreTranslate",
          kind: "libretranslate",
          config_revision: providerConfigRevision,
          settings: JSON.stringify({ baseUrl, apiKey: "fixture-key" }),
          enabled: 1,
          priority: 0,
          last_health: null,
          last_health_at: null,
          last_success_at: null,
          last_failure_at: null,
          last_error: null,
          consecutive_failures: 0,
          created_at: now,
          updated_at: now,
        })
        .execute();

      const jobId = await runtime.engine.enqueue("subtitles.translate", {
        artifactId: externalId,
        targetLanguage: "nl",
        providerId,
        providerConfigRevision,
      });
      await runtime.start();
      await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 10_000;
        const poll = async () => {
          const job = await runtime.engine.get(jobId);
          if (job?.status === "succeeded") {
            resolve();
            return;
          }
          if (job?.status === "failed") {
            reject(new Error(JSON.stringify(job)));
            return;
          }
          if (Date.now() >= deadline) {
            reject(new Error(`subtitle translation timed out: ${JSON.stringify(job)}`));
            return;
          }
          setTimeout(() => void poll(), 20);
        };
        void poll();
      });

      expect(received).toMatchObject({
        q: ["Hello"],
        source: "en",
        target: "nl",
        format: "html",
        api_key: "fixture-key",
      });
      expect(await fsp.readFile(path.join(root, "Show.en.srt"), "utf8")).toContain("Hello");
      expect(await fsp.readFile(path.join(root, "Show.nl.translated.srt"), "utf8")).toContain(
        "Hallo"
      );
      const translated = await ctx.handle.db
        .selectFrom("subtitle_artifacts")
        .selectAll()
        .where("origin", "=", "translated")
        .where("superseded_at", "is", null)
        .executeTakeFirstOrThrow();
      expect(translated).toMatchObject({
        language: "nl",
        parent_artifact_id: externalId,
        provider: null,
      });
      const health = await ctx.handle.db
        .selectFrom("subtitle_translation_providers")
        .select(["last_health", "last_success_at", "consecutive_failures"])
        .where("id", "=", providerId)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(health.last_health!)).toMatchObject({
        ok: true,
        sourceLanguage: "en",
        targetLanguage: "nl",
      });
      expect(health.last_success_at).not.toBeNull();
      expect(health.consecutive_failures).toBe(0);
      const events = await ctx.handle.db.selectFrom("events").select("type").execute();
      expect(events.map((event) => event.type)).toContain("subtitle.translated");
    } finally {
      if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
  });
});
