import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, sql } from "@mediarr/database";
import { RecycleBin } from "@mediarr/storage";
import { testRecycler } from "@mediarr/storage/testing";
import { SafeHttpClient, type HttpRequester, type SafeResponse } from "@mediarr/networking";
import {
  excludedByAudio,
  flagSatisfies,
  isUpgrade,
  languageMatches,
  MAX_SUBTITLE_BYTES,
  normalizeToUtf8,
  OCR_SUBTITLE_SCORE,
  OpenSubtitlesAdapter,
  satisfiesRequirement,
  scoreCandidate,
  SubtitleEngine,
  SubtitleInventory,
  synchronizeSubtitleText,
  synchronizedSubtitlePath,
  type LanguageProfile,
  type SubtitleCandidate,
  type SubtitleProviderAdapter,
  type SubtitleRequirement,
} from "./index.js";
import { syntheticPgs } from "./pgs.fixture.js";
import { testWriteAuthorizer } from "@mediarr/storage/testing";

const REQ_EN: SubtitleRequirement = {
  language: "en",
  forced: "no",
  hearingImpaired: "also",
  cutoffScore: 90,
  minScore: 20,
};
const PROFILE: LanguageProfile = {
  id: "p1",
  name: "Default",
  requirements: [REQ_EN],
  audioExclusions: ["en"],
  equivalences: { pt: ["pt-br"], en: [] },
};

describe("language semantics", () => {
  it("forced/HI modes: no excludes, only requires, also accepts both", () => {
    expect(flagSatisfies("no", false)).toBe(true);
    expect(flagSatisfies("no", true)).toBe(false);
    expect(flagSatisfies("only", true)).toBe(true);
    expect(flagSatisfies("only", false)).toBe(false);
    expect(flagSatisfies("also", true)).toBe(true);
    expect(flagSatisfies("also", false)).toBe(true);
  });

  it("regional equivalence maps pt-br onto pt", () => {
    expect(languageMatches("pt", "pt-BR", PROFILE.equivalences)).toBe(true);
    expect(languageMatches("pt", "es", PROFILE.equivalences)).toBe(false);
    expect(
      satisfiesRequirement(
        { ...REQ_EN, language: "pt" },
        { language: "pt-br", forced: false, hearingImpaired: false },
        PROFILE.equivalences
      )
    ).toBe(true);
  });

  it("audio exclusion skips same-language requirements except forced-only", () => {
    expect(excludedByAudio(REQ_EN, ["en"], PROFILE)).toBe(true);
    expect(excludedByAudio(REQ_EN, ["ja"], PROFILE)).toBe(false);
    expect(excludedByAudio({ ...REQ_EN, forced: "only" }, ["en"], PROFILE)).toBe(false); // forced subs still wanted
  });
});

describe("scoring + explainability", () => {
  const context = { releaseTitle: "Movie.2024.1080p.WEB-DL-FLUX", releaseGroup: "FLUX" };
  const base: SubtitleCandidate = {
    provider: "mock",
    providerPriority: 0,
    language: "en",
    forced: false,
    hearingImpaired: false,
    releaseName: "Movie.2024.1080p.WEB-DL-FLUX",
    format: "srt",
    hashMatch: false,
    downloadRef: "1",
  };

  it("preserves legacy profiles that omitted minimum/cutoff scores", () => {
    const legacy = JSON.parse(
      '{"language":"en","forced":"no","hearingImpaired":"also"}'
    ) as SubtitleRequirement;
    expect(scoreCandidate(base, legacy, context, {}).eligible).toBe(true);
    expect(isUpgrade(70, 170, legacy)).toBe(false);
    expect(isUpgrade(60, 70, legacy)).toBe(true);
  });

  it("rejects corrupt score thresholds instead of treating them as defaults", () => {
    for (const invalid of [null, -1, Number.NaN, Number.POSITIVE_INFINITY, "20"]) {
      const requirement = { ...REQ_EN, minScore: invalid } as SubtitleRequirement;
      expect(scoreCandidate(base, requirement, context, {}).eligible).toBe(false);
      expect(isUpgrade(null, 70, { ...REQ_EN, cutoffScore: invalid } as SubtitleRequirement)).toBe(
        false
      );
    }
  });

  it("hash match dominates; every component is explained", () => {
    const hashScored = scoreCandidate({ ...base, hashMatch: true }, REQ_EN, context, {});
    const exact = scoreCandidate(base, REQ_EN, context, {});
    expect(hashScored.score).toBeGreaterThan(exact.score);
    expect(hashScored.explanation.map((e) => e.reason)).toContain("file hash match");
    expect(exact.explanation.map((e) => e.reason)).toContain("exact release name match");
  });

  it("wrong flags are gates, not penalties", () => {
    const forcedWhenNo = scoreCandidate({ ...base, forced: true }, REQ_EN, context, {});
    expect(forcedWhenNo.eligible).toBe(false);
    expect(forcedWhenNo.rejection).toContain("forced");
  });

  it("upgrade only below cutoff and strictly better", () => {
    expect(isUpgrade(null, 50, REQ_EN)).toBe(true);
    expect(isUpgrade(50, 70, REQ_EN)).toBe(true);
    expect(isUpgrade(95, 100, REQ_EN)).toBe(false); // cutoff met
    expect(isUpgrade(50, 50, REQ_EN)).toBe(false);
  });
});

describe("charset normalization", () => {
  it("decodes Windows punctuation instead of Latin-1 control characters", () => {
    expect(normalizeToUtf8(Uint8Array.from([0x80, 0x91, 0x92, 0x93, 0x94, 0x96, 0x9c]))).toEqual({
      text: "\u20ac\u2018\u2019\u201c\u201d\u2013\u0153",
      detected: "windows-1252",
    });
  });
  it("handles UTF-8 BOM, UTF-16LE/BE, latin-1 and clean UTF-8", () => {
    const text = "1\n00:00:01,000 --> 00:00:02,000\nCafé résumé\n";
    expect(normalizeToUtf8(Buffer.from(text, "utf8")).detected).toBe("utf-8");
    expect(
      normalizeToUtf8(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)])).text
    ).toBe(text);
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
    expect(normalizeToUtf8(le)).toEqual({ text, detected: "utf-16le" });
    const latin = Buffer.from(text, "latin1");
    const result = normalizeToUtf8(latin);
    expect(result.detected).toBe("windows-1252");
    expect(result.text).toContain("Café");
  });
});

describe("subtitle synchronization", () => {
  it("shifts SRT cue boundaries while preserving cue text and line endings", () => {
    const result = synchronizeSubtitleText(
      "1\r\n00:00:01,000 --> 00:00:02,500\r\nHello\r\n\r\n",
      1500,
      "srt"
    );
    expect(result.text).toBe("1\r\n00:00:02,500 --> 00:00:04,000\r\nHello\r\n\r\n");
    expect(result.preview).toMatchObject({ format: "srt", cueCount: 1, clampedCueCount: 0 });
    expect(result.preview.cues[0]).toMatchObject({ startMs: 1000, syncedStartMs: 2500 });
  });

  it("supports WebVTT minute timestamps and reports negative-time clamping", () => {
    const result = synchronizeSubtitleText(
      "WEBVTT\n\n00:01.000 --> 00:03.000 align:start\nHello\n",
      -1500,
      "vtt"
    );
    expect(result.text).toContain("00:00:00.000 --> 00:00:01.500 align:start");
    expect(result.preview.clampedCueCount).toBe(1);
  });

  it("fails closed for malformed/unsupported/no-op synchronization", () => {
    expect(() => synchronizeSubtitleText("WEBVTT\n\nnot a cue\n", 1000, "vtt")).toThrow(
      /No subtitle cues/
    );
    expect(() => synchronizeSubtitleText("1\n00:00:01,000 --> bad\nX\n", 1000, "srt")).toThrow(
      /Invalid subtitle cue timing/
    );
    expect(() =>
      synchronizeSubtitleText("1\n00:00:01,000 --> 00:00:02,000\nX\n", 1000, "ass")
    ).toThrow(/supports SRT and WebVTT/);
    expect(() => synchronizedSubtitlePath("/tmp/a.srt", 0)).toThrow(/non-zero/);
  });
});

describe("inventory + wanted (db-backed)", () => {
  let dbCtx: TestDbContext;
  let tmp: string;
  beforeEach(async () => {
    dbCtx = await createSqliteTestDb();
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-subs-"));
  });
  afterEach(async () => {
    await dbCtx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  async function makeMediaAsset(
    withEmbeddedLangs: { lang: string; forced?: boolean; codec?: string }[] = []
  ): Promise<{ id: string; path: string }> {
    const mediaPath = path.join(tmp, "Movie (2024)", "Movie (2024).mkv");
    await fsp.mkdir(path.dirname(mediaPath), { recursive: true });
    await fsp.writeFile(mediaPath, "media");
    const id = randomUUID();
    await dbCtx.handle.db
      .insertInto("file_assets")
      .values({
        id,
        path: mediaPath,
        size_bytes: 5,
        mtime: null,
        media_info: JSON.stringify({
          container: "matroska",
          durationSeconds: 100,
          video: null,
          audio: [{ codec: "ac3", channels: 6, language: "ja" }],
          subtitles: withEmbeddedLangs.map((s) => ({
            language: s.lang,
            forced: s.forced ?? false,
            hearingImpaired: false,
            ...(s.codec ? { codec: s.codec } : {}),
          })),
          bitrate: null,
          analyzedAt: nowIso(),
        }),
        discovered_at: nowIso(),
        verified_at: null,
        missing_since: null,
        created_at: nowIso(),
        updated_at: nowIso(),
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
      })
      .execute();
    return { id, path: mediaPath };
  }

  it("records image-based embedded streams and refuses to extract them as text", async () => {
    const inventory = new SubtitleInventory(dbCtx.handle.db);
    const media = await makeMediaAsset([
      { lang: "en", codec: "hdmv_pgs_subtitle" },
      { lang: "nl", codec: "subrip" },
    ]);
    expect(await inventory.syncEmbedded(media.id)).toBe(2);
    const rows = await dbCtx.handle.db
      .selectFrom("subtitle_artifacts")
      .select(["id", "language", "format"])
      .where("media_file_asset_id", "=", media.id)
      .orderBy("stream_index")
      .execute();
    expect(rows.map((row) => [row.language, row.format])).toEqual([
      ["en", "bitmap"],
      ["nl", "text"],
    ]);
    const engine = new SubtitleEngine(dbCtx.handle.db, undefined, testWriteAuthorizer());
    let ran = false;
    await expect(
      engine.extractEmbedded(rows[0]!.id, media.path, async () => {
        ran = true;
      })
    ).rejects.toThrow(/image-based/);
    expect(ran).toBe(false);
  });

  it("converts an embedded PGS stream to an SRT sidecar with OCR, ranked below providers (TODO 184)", async () => {
    const inventory = new SubtitleInventory(dbCtx.handle.db);
    const media = await makeMediaAsset([
      { lang: "nl", codec: "hdmv_pgs_subtitle" },
      { lang: "ja", codec: "hdmv_pgs_subtitle" },
      { lang: "en", codec: "subrip" },
    ]);
    await inventory.syncEmbedded(media.id);
    const rows = await dbCtx.handle.db
      .selectFrom("subtitle_artifacts")
      .select(["id"])
      .where("media_file_asset_id", "=", media.id)
      .orderBy("stream_index")
      .execute();
    const engine = new SubtitleEngine(dbCtx.handle.db, undefined, testWriteAuthorizer());
    const seen: { stream: number; language: string[] } = { stream: -1, language: [] };
    const texts = ["Hallo daar", "", "Tot ziens"];
    const deps = {
      codec: "hdmv_pgs_subtitle",
      extractSup: async (_media: string, stream: number, out: string) => {
        seen.stream = stream;
        await fsp.writeFile(
          out,
          syntheticPgs([
            { startMs: 1000, endMs: 2000 },
            { startMs: 3000, endMs: 3500 },
            { startMs: 5000, endMs: 6500 },
          ])
        );
      },
      recognize: async (image: string, language: string) => {
        seen.language.push(language);
        expect((await fsp.readFile(image)).subarray(0, 2).toString("ascii")).toBe("P5");
        return texts[seen.language.length - 1]!;
      },
    };
    const created = await engine.ocrEmbedded(rows[0]!.id, media.path, deps);
    expect(seen.stream).toBe(0);
    expect(seen.language).toEqual(["nld", "nld", "nld"]);
    expect(created).toMatchObject({
      kind: "external",
      origin: "ocr",
      provider: "tesseract",
      score: OCR_SUBTITLE_SCORE,
      parent_artifact_id: rows[0]!.id,
      language: "nl",
      format: "srt",
    });
    expect(created.path!.endsWith("Movie (2024).nl.ocr.srt")).toBe(true);
    expect(await fsp.readFile(created.path!, "utf8")).toBe(
      "1\n00:00:01,000 --> 00:00:02,000\nHallo daar\n\n2\n00:00:05,000 --> 00:00:06,500\nTot ziens\n"
    );
    expect(OCR_SUBTITLE_SCORE).toBeLessThan(70);

    // no OCR model for the language, a non-PGS bitmap codec, or a text stream: refused, nothing run
    const before = seen.language.length;
    await expect(engine.ocrEmbedded(rows[1]!.id, media.path, deps)).rejects.toThrow(/No OCR model/);
    await expect(
      engine.ocrEmbedded(rows[0]!.id, media.path, { ...deps, codec: "dvd_subtitle" })
    ).rejects.toThrow(/Only Blu-ray PGS/);
    await expect(engine.ocrEmbedded(rows[2]!.id, media.path, deps)).rejects.toThrow(
      /only image-based/
    );
    expect(seen.language.length).toBe(before);
    // a stream where OCR recognises nothing places no file
    await expect(
      engine.ocrEmbedded(rows[0]!.id, media.path, { ...deps, recognize: async () => "  " })
    ).rejects.toThrow(/recognised no text/);
  });

  it("embedded streams satisfy requirements; missing languages become wanted with reasons", async () => {
    const inventory = new SubtitleInventory(dbCtx.handle.db);
    const media = await makeMediaAsset([{ lang: "en" }]);
    expect(await inventory.syncEmbedded(media.id)).toBe(1);

    const profile: LanguageProfile = {
      ...PROFILE,
      audioExclusions: [],
      requirements: [REQ_EN, { ...REQ_EN, language: "nl" }],
    };
    const wanted = await inventory.wanted(media.id, media.path, profile, ["ja"]);
    expect(wanted).toHaveLength(1);
    expect(wanted[0]!.requirement.language).toBe("nl");
    expect(wanted[0]!.reason).toContain("no nl subtitle");
  });

  it("retires disappeared sidecars, rediscovers their return and preserves inventory on listing failure", async () => {
    const inventory = new SubtitleInventory(dbCtx.handle.db);
    const media = await makeMediaAsset();
    const sidecar = media.path.replace(/\.mkv$/, ".en.srt");
    await fsp.writeFile(sidecar, "original");
    expect(await inventory.discoverExternal(media.id, media.path)).toBe(1);
    expect(await inventory.wanted(media.id, media.path, PROFILE, ["ja"])).toHaveLength(0);
    const moved = path.dirname(media.path) + "-moved";
    await fsp.rename(path.dirname(media.path), moved);
    expect(await inventory.discoverExternal(media.id, media.path)).toBe(0);
    expect(await inventory.artifactsFor(media.id)).toHaveLength(1);
    await fsp.rename(moved, path.dirname(media.path));
    await fsp.unlink(sidecar);
    await inventory.discoverExternal(media.id, media.path);
    expect(await inventory.artifactsFor(media.id)).toHaveLength(0);
    expect(await inventory.wanted(media.id, media.path, PROFILE, ["ja"])).toHaveLength(1);
    await fsp.writeFile(sidecar, "returned");
    expect(await inventory.discoverExternal(media.id, media.path)).toBe(1);
    expect(await inventory.artifactsFor(media.id)).toHaveLength(1);
  });

  it("external sidecars are discovered with language/flag parsing", async () => {
    const inventory = new SubtitleInventory(dbCtx.handle.db);
    const media = await makeMediaAsset();
    await fsp.writeFile(path.join(tmp, "Movie (2024)", "Movie (2024).en.forced.srt"), "subs");
    expect(await inventory.discoverExternal(media.id, media.path)).toBe(1);
    const artifacts = await inventory.artifactsFor(media.id);
    expect(artifacts[0]).toMatchObject({
      language: "en",
      forced: 1,
      kind: "external",
      origin: "original",
    });
  });

  it("audio exclusion removes moot requirements from wanted", async () => {
    const inventory = new SubtitleInventory(dbCtx.handle.db);
    const media = await makeMediaAsset();
    // audio is ja; profile excludes en when audio is en — here audio is ja, so en is wanted
    const wantedJa = await inventory.wanted(media.id, media.path, PROFILE, ["ja"]);
    expect(wantedJa).toHaveLength(1);
    // with english audio, the en requirement is excluded
    const wantedEn = await inventory.wanted(media.id, media.path, PROFILE, ["en"]);
    expect(wantedEn).toHaveLength(0);
  });
});

describe("engine (db-backed)", () => {
  let dbCtx: TestDbContext;
  let tmp: string;
  let mediaPath: string;
  let mediaAssetId: string;

  beforeEach(async () => {
    dbCtx = await createSqliteTestDb();
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-subeng-"));
    mediaPath = path.join(tmp, "Show - S01E05 - Title - WEBDL-1080p.mkv");
    await fsp.writeFile(mediaPath, "media");
    mediaAssetId = randomUUID();
    await dbCtx.handle.db
      .insertInto("file_assets")
      .values({
        id: mediaAssetId,
        path: mediaPath,
        size_bytes: 5,
        mtime: null,
        media_info: null,
        discovered_at: nowIso(),
        verified_at: null,
        missing_since: null,
        created_at: nowIso(),
        updated_at: nowIso(),
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
      })
      .execute();
  });
  afterEach(async () => {
    await dbCtx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  function mockProvider(
    key: string,
    behavior: Partial<SubtitleProviderAdapter>
  ): SubtitleProviderAdapter {
    return {
      key,
      search: behavior.search ?? (async () => []),
      download:
        behavior.download ?? (async () => Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nHello\n")),
    };
  }

  it("backs a failing provider off for longer each time and resets after a success (TODO 184)", async () => {
    const engine = new SubtitleEngine(dbCtx.handle.db, undefined, testWriteAuthorizer());
    let fail = true;
    engine.register(
      mockProvider("flaky", {
        search: async () => {
          if (fail) throw new Error("503 unavailable");
          return [];
        },
      }),
      0
    );
    const ctx = { releaseTitle: "Show.S01E05", releaseGroup: null, season: 1, episode: 5 };
    const query = { mediaTitle: "Show", season: 1, episode: 5 };
    let clock = Date.parse("2026-10-24T12:00:00Z");
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const until = async () =>
        Date.parse(
          (await engine.search(REQ_EN, ctx, PROFILE, query)).providerErrors[0]!.throttledUntil!
        );
      const first = (await until()) - clock; // 1 minute
      clock += first + 1;
      const second = (await until()) - clock; // 4 minutes
      expect(first).toBe(60_000);
      expect(second).toBe(240_000);
      // while throttled the provider is skipped, not called
      const skipped = await engine.search(REQ_EN, ctx, PROFILE, query);
      expect(skipped.providerErrors[0]!.error).toMatch(/throttled/);
      clock += second + 1;
      fail = false;
      expect((await engine.search(REQ_EN, ctx, PROFILE, query)).providerErrors).toEqual([]);
      fail = true;
      clock += 1;
      expect((await until()) - clock).toBe(60_000); // reset to the first step
    } finally {
      now.mockRestore();
    }
  });

  it("searches across providers; a failing provider is throttled while others serve", async () => {
    const engine = new SubtitleEngine(dbCtx.handle.db, undefined, testWriteAuthorizer());
    engine.register(
      mockProvider("down", {
        search: async () => {
          throw new Error("429 too many requests");
        },
      }),
      0
    );
    engine.register(
      mockProvider("up", {
        search: async () => [
          {
            language: "en",
            forced: false,
            hearingImpaired: false,
            releaseName: "Show.S01E05.WEBDL",
            format: "srt",
            hashMatch: false,
            downloadRef: "42",
          },
        ],
      }),
      1
    );

    const report = await engine.search(
      REQ_EN,
      { releaseTitle: "Show.S01E05.WEBDL", releaseGroup: null, season: 1, episode: 5 },
      PROFILE,
      {
        mediaTitle: "Show",
        season: 1,
        episode: 5,
      }
    );
    expect(report.candidates).toHaveLength(1);
    expect(report.providerErrors[0]!.provider).toBe("down");
    expect(report.providerErrors[0]!.throttledUntil).toBeTruthy();

    // second search: the failed provider is skipped as throttled (adaptive retry)
    const second = await engine.search(REQ_EN, { releaseTitle: "x", releaseGroup: null }, PROFILE, {
      mediaTitle: "x",
    });
    expect(second.providerErrors[0]!.error).toContain("throttled");
  });

  it("places only the matching episode when a higher-priority provider reports a conflicting hash hit", async () => {
    const engine = new SubtitleEngine(dbCtx.handle.db, undefined, testWriteAuthorizer());
    const downloads: string[] = [];
    for (const [priority, releaseName] of ["Show_S01E04_WEB", "Show.1x05.WEB"].entries()) {
      engine.register(mockProvider(`provider-${priority}`, {
        search: async () => [{
          language: "en", forced: false, hearingImpaired: false, releaseName, format: "srt",
          hashMatch: priority === 0, downloadRef: releaseName,
        }],
        download: async (ref) => {
          downloads.push(ref);
          return Buffer.from(`1\n00:00:01,000 --> 00:00:02,000\n${ref}\n`);
        },
      }), priority);
    }
    const report = await engine.search(
      REQ_EN,
      { releaseTitle: "Show.S01E05.WEBDL", releaseGroup: null, season: 1, episode: 5 },
      PROFILE,
      { mediaTitle: "Show", season: 1, episode: 5, fileHash: "0011223344556677" }
    );
    expect(report.providerErrors).toEqual([]);
    expect(report.candidates.map((entry) => entry.eligible)).toEqual([true, false]);
    const placed = await engine.downloadAndPlace(report.candidates[0]!, mediaAssetId, mediaPath, REQ_EN);
    expect(downloads).toEqual(["Show.1x05.WEB"]);
    expect(await fsp.readFile(placed.path, "utf8")).toContain("Show.1x05.WEB");
  });

  it("protects original sidecars automatically and permits explicitly requested recoverable replacement", async () => {
    const engine = new SubtitleEngine(dbCtx.handle.db, undefined, testWriteAuthorizer());
    const download = vi.fn(async () => Buffer.from("replacement"));
    engine.register(mockProvider("prov", { download }), 0);
    const target = mediaPath.replace(/\.mkv$/, ".en.srt");
    await fsp.writeFile(target, "original");
    await new SubtitleInventory(dbCtx.handle.db).discoverExternal(mediaAssetId, mediaPath);
    const scored = {
      candidate: {
        provider: "prov",
        providerPriority: 0,
        language: "en",
        forced: false,
        hearingImpaired: false,
        releaseName: "r",
        format: "srt",
        hashMatch: false,
        downloadRef: "1",
      },
      score: 80,
      explanation: [],
      eligible: true,
      rejection: null,
    };
    await expect(engine.downloadAndPlace(scored, mediaAssetId, mediaPath, REQ_EN)).rejects.toThrow(
      /original subtitle/
    );
    expect(download).not.toHaveBeenCalled();
    const placed = await engine.downloadAndPlace(scored, mediaAssetId, mediaPath, REQ_EN, {
      replaceOriginal: true,
    });
    expect(await fsp.readFile(target, "utf8")).toBe("replacement");
    expect(await fsp.readFile(placed.backedUp!, "utf8")).toBe("original");
  });

  it("rechecks original registration and unregistered occupancy after a provider download", async () => {
    const engine = new SubtitleEngine(dbCtx.handle.db, undefined, testWriteAuthorizer());
    const target = mediaPath.replace(/\.mkv$/, ".en.srt");
    let register = false;
    engine.register(
      mockProvider("prov", {
        download: async () => {
          await fsp.writeFile(target, "new original");
          if (register)
            await new SubtitleInventory(dbCtx.handle.db).discoverExternal(mediaAssetId, mediaPath);
          return Buffer.from("replacement");
        },
      }),
      0
    );
    const scored = {
      candidate: {
        provider: "prov",
        providerPriority: 0,
        language: "en",
        forced: false,
        hearingImpaired: false,
        releaseName: "r",
        format: "srt",
        hashMatch: false,
        downloadRef: "1",
      },
      score: 80,
      explanation: [],
      eligible: true,
      rejection: null,
    };
    await expect(engine.downloadAndPlace(scored, mediaAssetId, mediaPath, REQ_EN)).rejects.toThrow(
      /unregistered subtitle/
    );
    expect(await fsp.readFile(target, "utf8")).toBe("new original");
    register = true;
    await expect(engine.downloadAndPlace(scored, mediaAssetId, mediaPath, REQ_EN)).rejects.toThrow(
      /original subtitle/
    );
    expect(await fsp.readFile(target, "utf8")).toBe("new original");
    expect((await fsp.readdir(tmp)).filter((name) => name.endsWith(".bak"))).toHaveLength(0);
  });

  it("downloads, normalizes charset, places next to media, backs up on replace, upgrades by score", async () => {
    const engine = new SubtitleEngine(dbCtx.handle.db, undefined, testWriteAuthorizer());
    const latin1Payload = Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nCafé\n", "latin1");
    engine.register(mockProvider("prov", { download: async () => latin1Payload }), 0);

    const scored = {
      candidate: {
        provider: "prov",
        providerPriority: 0,
        language: "en",
        forced: false,
        hearingImpaired: false,
        releaseName: "r",
        format: "srt",
        hashMatch: false,
        downloadRef: "1",
      },
      score: 50,
      explanation: [],
      eligible: true,
      rejection: null,
    };
    await expect(
      engine.downloadAndPlace(
        { ...scored, eligible: false, rejection: "wrong flags" },
        mediaAssetId,
        mediaPath,
        REQ_EN
      )
    ).rejects.toThrow(/not eligible/);
    expect(
      await dbCtx.handle.db.selectFrom("subtitle_artifacts").selectAll().execute()
    ).toHaveLength(0);
    const placed = await engine.downloadAndPlace(scored, mediaAssetId, mediaPath, REQ_EN);
    expect(placed.path).toBe(path.join(tmp, "Show - S01E05 - Title - WEBDL-1080p.en.srt"));
    expect(placed.detectedCharset).toBe("windows-1252");
    expect(await fsp.readFile(placed.path, "utf8")).toContain("Café"); // normalized to UTF-8

    // not an upgrade → refused
    await expect(
      engine.downloadAndPlace({ ...scored, score: 40 }, mediaAssetId, mediaPath, REQ_EN)
    ).rejects.toThrow(/not an upgrade/);

    // better score → replaces with backup, supersedes old artifact
    const upgraded = await engine.downloadAndPlace(
      { ...scored, score: 80 },
      mediaAssetId,
      mediaPath,
      REQ_EN
    );
    expect(upgraded.backedUp).toContain(".bak");
    const artifacts = await dbCtx.handle.db.selectFrom("subtitle_artifacts").selectAll().execute();
    expect(artifacts.filter((a) => a.superseded_at === null)).toHaveLength(1);
    expect(artifacts.filter((a) => a.superseded_at !== null)).toHaveLength(1);

    // HI and non-HI are separate artifacts, even when the first already has a higher score.
    const hi = await engine.downloadAndPlace(
      { ...scored, candidate: { ...scored.candidate, hearingImpaired: true }, score: 30 },
      mediaAssetId,
      mediaPath,
      { ...REQ_EN, hearingImpaired: "only" }
    );
    expect(hi.path).not.toBe(upgraded.path);
    expect(await fsp.readFile(upgraded.path, "utf8")).toContain("Caf");
    const siblings = await dbCtx.handle.db
      .selectFrom("subtitle_artifacts")
      .selectAll()
      .where("superseded_at", "is", null)
      .execute();
    expect(siblings.map((row) => Number(row.hearing_impaired)).sort()).toEqual([0, 1]);

    // cutoff met → further upgrades refused
    await expect(
      engine.downloadAndPlace({ ...scored, score: 95 }, mediaAssetId, mediaPath, {
        ...REQ_EN,
        cutoffScore: 70,
      })
    ).rejects.toThrow(/not an upgrade/);
  });

  it("bounds provider payloads and rejects filename-injection formats before placement", async () => {
    const engine = new SubtitleEngine(dbCtx.handle.db, undefined, testWriteAuthorizer());
    engine.register(
      mockProvider("oversized", {
        download: async () => new Uint8Array(MAX_SUBTITLE_BYTES + 1),
      }),
      0
    );
    const scored = {
      candidate: {
        provider: "oversized",
        providerPriority: 0,
        language: "en",
        forced: false,
        hearingImpaired: false,
        releaseName: "r",
        format: "srt",
        hashMatch: false,
        downloadRef: "large",
      },
      score: 50,
      explanation: [],
      eligible: true,
      rejection: null,
    };
    await expect(engine.downloadAndPlace(scored, mediaAssetId, mediaPath, REQ_EN)).rejects.toThrow(
      /16 MiB safety limit/
    );

    engine.register(
      mockProvider("malicious", {
        download: async () => Buffer.from("subtitle"),
      }),
      1
    );
    await expect(
      engine.downloadAndPlace(
        {
          ...scored,
          candidate: { ...scored.candidate, provider: "malicious", format: "../escape" },
        },
        mediaAssetId,
        mediaPath,
        REQ_EN
      )
    ).rejects.toThrow(/format is not safe/);
    expect(
      await dbCtx.handle.db.selectFrom("subtitle_artifacts").selectAll().execute()
    ).toHaveLength(0);
  });

  it("R11: journaled placement — recycles the replaced subtitle and records a journal plan", async () => {
    const recycleBin = testRecycler(new RecycleBin(dbCtx.handle.db, path.join(tmp, "recycle")));
    const engine = new SubtitleEngine(dbCtx.handle.db, recycleBin, testWriteAuthorizer());
    engine.register(
      mockProvider("prov", {
        download: async () => Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nHi\n"),
      }),
      0
    );
    const scored = {
      candidate: {
        provider: "prov",
        providerPriority: 0,
        language: "en",
        forced: false,
        hearingImpaired: false,
        releaseName: "r",
        format: "srt",
        hashMatch: false,
        downloadRef: "1",
      },
      score: 50,
      explanation: [],
      eligible: true,
      rejection: null,
    };

    const placed = await engine.downloadAndPlace(scored, mediaAssetId, mediaPath, REQ_EN);
    expect(await fsp.readFile(placed.path, "utf8")).toContain("Hi");
    // the placement went THROUGH the journal (an import plan was materialized)
    const plans = await dbCtx.handle.db.selectFrom("import_plans").selectAll().execute();
    expect(plans.length).toBeGreaterThanOrEqual(1);

    // upgrade replaces via the RecycleBin (soft delete), not a raw .bak
    const upgraded = await engine.downloadAndPlace(
      { ...scored, score: 85 },
      mediaAssetId,
      mediaPath,
      REQ_EN
    );
    expect(upgraded.backedUp).toContain(path.join("recycle"));
    expect(upgraded.backedUp).not.toContain(".bak");
    const recycled = await dbCtx.handle.db.selectFrom("recycle_items").selectAll().execute();
    expect(recycled.length).toBe(1);
    expect(await fsp.readFile(placed.path, "utf8")).toContain("Hi"); // new content in place
  });

  it("restores the active sidecar when journal execution fails after a recycle", async () => {
    const recycler = testRecycler(new RecycleBin(dbCtx.handle.db, path.join(tmp, "recycle")));
    const first = new SubtitleEngine(dbCtx.handle.db, recycler, testWriteAuthorizer());
    first.register(
      mockProvider("prov", {
        download: async () => Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nOld\n"),
      }),
      0
    );
    const scored = {
      candidate: {
        provider: "prov",
        providerPriority: 0,
        language: "en",
        forced: false,
        hearingImpaired: false,
        releaseName: "r",
        format: "srt",
        hashMatch: false,
        downloadRef: "1",
      },
      score: 50,
      explanation: [],
      eligible: true,
      rejection: null,
    };
    const original = await first.downloadAndPlace(scored, mediaAssetId, mediaPath, REQ_EN);

    const grant = testWriteAuthorizer();
    let authorizationCalls = 0;
    const deniesJournalExecution = async () => {
      authorizationCalls++;
      return authorizationCalls <= 2 ? grant() : null;
    };
    const failing = new SubtitleEngine(dbCtx.handle.db, recycler, deniesJournalExecution);
    failing.register(
      mockProvider("prov", {
        download: async () => Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nNew\n"),
      }),
      0
    );

    await expect(
      failing.downloadAndPlace({ ...scored, score: 80 }, mediaAssetId, mediaPath, REQ_EN)
    ).rejects.toThrow(/journaled subtitle transformation failed/);
    expect(await fsp.readFile(original.path, "utf8")).toContain("Old");
    expect(
      await dbCtx.handle.db
        .selectFrom("subtitle_artifacts")
        .select("id")
        .where("id", "=", original.artifactId)
        .where("superseded_at", "is", null)
        .executeTakeFirst()
    ).toEqual({ id: original.artifactId });
    expect(
      await dbCtx.handle.db
        .selectFrom("recycle_items")
        .select("restored_at")
        .where("original_path", "=", original.path)
        .executeTakeFirst()
    ).toMatchObject({ restored_at: expect.any(String) });
  });

  it("restores the active sidecar when artifact persistence fails after publication", async () => {
    const recycler = testRecycler(new RecycleBin(dbCtx.handle.db, path.join(tmp, "recycle")));
    const engine = new SubtitleEngine(dbCtx.handle.db, recycler, testWriteAuthorizer());
    let subtitleText = "Old";
    engine.register(
      mockProvider("prov", {
        download: async () => Buffer.from(`1\n00:00:01,000 --> 00:00:02,000\n${subtitleText}\n`),
      }),
      0
    );
    const scored = {
      candidate: {
        provider: "prov",
        providerPriority: 0,
        language: "en",
        forced: false,
        hearingImpaired: false,
        releaseName: "r",
        format: "srt",
        hashMatch: false,
        downloadRef: "1",
      },
      score: 50,
      explanation: [],
      eligible: true,
      rejection: null,
    };
    const original = await engine.downloadAndPlace(scored, mediaAssetId, mediaPath, REQ_EN);
    subtitleText = "New";
    await sql`
      CREATE TRIGGER reject_replacement_subtitle_artifact
      BEFORE INSERT ON subtitle_artifacts
      WHEN NEW.origin = 'downloaded' AND NEW.score = 80
      BEGIN
        SELECT RAISE(ABORT, 'forced subtitle artifact persistence failure');
      END
    `.execute(dbCtx.handle.db);

    await expect(
      engine.downloadAndPlace({ ...scored, score: 80 }, mediaAssetId, mediaPath, REQ_EN)
    ).rejects.toThrow(/forced subtitle artifact persistence failure/);

    expect(await fsp.readFile(original.path, "utf8")).toContain("Old");
    expect(
      await dbCtx.handle.db
        .selectFrom("subtitle_artifacts")
        .select("id")
        .where("id", "=", original.artifactId)
        .where("superseded_at", "is", null)
        .executeTakeFirst()
    ).toEqual({ id: original.artifactId });
    expect(
      await dbCtx.handle.db
        .selectFrom("recycle_items")
        .select("restored_at")
        .where("original_path", "=", original.path)
        .executeTakeFirst()
    ).toMatchObject({ restored_at: expect.any(String) });
  });

  it("restores the active sidecar when the journal fails after it renamed the staged output", async () => {
    const recycler = testRecycler(new RecycleBin(dbCtx.handle.db, path.join(tmp, "recycle")));
    const engine = new SubtitleEngine(dbCtx.handle.db, recycler, testWriteAuthorizer());
    let subtitleText = "Old";
    engine.register(
      mockProvider("prov", {
        download: async () => Buffer.from(`1\n00:00:01,000 --> 00:00:02,000\n${subtitleText}\n`),
      }),
      0
    );
    const scored = {
      candidate: {
        provider: "prov",
        providerPriority: 0,
        language: "en",
        forced: false,
        hearingImpaired: false,
        releaseName: "r",
        format: "srt",
        hashMatch: false,
        downloadRef: "1",
      },
      score: 50,
      explanation: [],
      eligible: true,
      rejection: null,
    };
    const original = await engine.downloadAndPlace(scored, mediaAssetId, mediaPath, REQ_EN);
    subtitleText = "New";
    await sql`
      CREATE TRIGGER reject_subtitle_journal_place_completion
      BEFORE UPDATE OF state ON file_operations
      WHEN NEW.state = 'done' AND OLD.kind = 'place'
      BEGIN
        SELECT RAISE(ABORT, 'forced journal completion failure');
      END
    `.execute(dbCtx.handle.db);

    await expect(
      engine.downloadAndPlace({ ...scored, score: 80 }, mediaAssetId, mediaPath, REQ_EN)
    ).rejects.toThrow(/journaled subtitle transformation failed/);

    expect(await fsp.readFile(original.path, "utf8")).toContain("Old");
    expect(
      await dbCtx.handle.db
        .selectFrom("subtitle_artifacts")
        .select("id")
        .where("id", "=", original.artifactId)
        .where("superseded_at", "is", null)
        .executeTakeFirst()
    ).toEqual({ id: original.artifactId });
    expect(
      await dbCtx.handle.db
        .selectFrom("recycle_items")
        .select("restored_at")
        .where("original_path", "=", original.path)
        .executeTakeFirst()
    ).toMatchObject({ restored_at: expect.any(String) });
  });

  it("places a speech-to-text subtitle as a transcribed sidecar and rejects untimed output", async () => {
    const engine = new SubtitleEngine(dbCtx.handle.db, undefined, testWriteAuthorizer());
    const srt = "1\n00:00:01,000 --> 00:00:02,000\nHello\n";
    const placed = await engine.transcribe(mediaAssetId, mediaPath, "en", async (media, lang) => {
      expect(media).toBe(mediaPath);
      expect(lang).toBe("en");
      return srt;
    });
    expect(placed).toMatchObject({
      origin: "transcribed",
      language: "en",
      format: "srt",
      provider: "whisper",
    });
    expect(placed.path).toMatch(/\.en\.transcribed\.srt$/);
    expect(await fsp.readFile(placed.path!, "utf8")).toBe(srt);
    await expect(
      engine.transcribe(mediaAssetId, mediaPath, "en", async () => "no timings")
    ).rejects.toThrow(/no timed subtitles/);
  });

  it("extracts embedded subtitles with lineage", async () => {
    const engine = new SubtitleEngine(dbCtx.handle.db, undefined, testWriteAuthorizer());
    const embeddedId = randomUUID();
    await dbCtx.handle.db
      .insertInto("subtitle_artifacts")
      .values({
        id: embeddedId,
        media_file_asset_id: mediaAssetId,
        language: "en",
        forced: 0,
        hearing_impaired: 0,
        kind: "embedded",
        origin: "original",
        parent_artifact_id: null,
        path: null,
        stream_index: 2,
        provider: null,
        score: null,
        format: null,
        superseded_at: null,
        created_at: nowIso(),
      })
      .execute();

    let runnerArgs: { stream: number; out: string } | null = null;
    const extracted = await engine.extractEmbedded(
      embeddedId,
      mediaPath,
      async (_m, stream, out) => {
        runnerArgs = { stream, out };
        await fsp.writeFile(out, "extracted subs");
      }
    );
    expect(runnerArgs!.stream).toBe(2);
    expect(extracted.origin).toBe("extracted");
    expect(extracted.parent_artifact_id).toBe(embeddedId);
    expect(await fsp.readFile(extracted.path!, "utf8")).toBe("extracted subs");

    const repeated = await engine.extractEmbedded(
      embeddedId,
      mediaPath,
      async (_m, _stream, out) => {
        await fsp.writeFile(out, "replacement subs");
      }
    );
    expect(repeated.origin).toBe("extracted");
    expect(repeated.path).toBe(extracted.path);
    expect(await fsp.readFile(repeated.path!, "utf8")).toBe("replacement subs");
    expect(
      await dbCtx.handle.db
        .selectFrom("subtitle_artifacts")
        .selectAll()
        .where("path", "=", repeated.path!)
        .where("superseded_at", "is", null)
        .execute()
    ).toHaveLength(1);
  });

  it("synchronizes an external subtitle through the journal without touching the source", async () => {
    const engine = new SubtitleEngine(dbCtx.handle.db, undefined, testWriteAuthorizer());
    const originalPath = path.join(tmp, "Show - S01E05 - Title - WEBDL-1080p.en.srt");
    const originalText = "1\n00:00:01,000 --> 00:00:02,000\nHello\n";
    await fsp.writeFile(originalPath, originalText);
    const originalId = randomUUID();
    await dbCtx.handle.db
      .insertInto("subtitle_artifacts")
      .values({
        id: originalId,
        media_file_asset_id: mediaAssetId,
        language: "en",
        forced: 0,
        hearing_impaired: 0,
        kind: "external",
        origin: "original",
        parent_artifact_id: null,
        path: originalPath,
        stream_index: null,
        provider: null,
        score: 70,
        format: "srt",
        superseded_at: null,
        created_at: nowIso(),
      })
      .execute();

    const synced = await engine.synchronize(originalId, 1500);
    expect(synced).toMatchObject({
      sourceArtifactId: originalId,
      offsetMs: 1500,
      cueCount: 1,
      backedUp: null,
    });
    expect(await fsp.readFile(originalPath, "utf8")).toBe(originalText);
    expect(await fsp.readFile(synced.path, "utf8")).toContain("00:00:02,500 --> 00:00:03,500");
    const derived = await dbCtx.handle.db
      .selectFrom("subtitle_artifacts")
      .selectAll()
      .where("id", "=", synced.artifactId)
      .executeTakeFirstOrThrow();
    expect(derived).toMatchObject({
      origin: "synced",
      parent_artifact_id: originalId,
      kind: "external",
    });

    const repeated = await engine.synchronize(originalId, 1500);
    expect(repeated.backedUp).toContain(".bak");
    expect(await fsp.readFile(repeated.backedUp!, "utf8")).toContain("00:00:02,500");
    expect(
      await dbCtx.handle.db
        .selectFrom("subtitle_artifacts")
        .selectAll()
        .where("path", "=", synced.path)
        .where("superseded_at", "is", null)
        .execute()
    ).toHaveLength(1);
  });

  it("translation preserves the original file and records lineage", async () => {
    const engine = new SubtitleEngine(dbCtx.handle.db, undefined, testWriteAuthorizer());
    const originalPath = path.join(tmp, "Show - S01E05 - Title - WEBDL-1080p.en.srt");
    await fsp.writeFile(originalPath, "1\n00:00:01,000 --> 00:00:02,000\nHello\n");
    const originalId = randomUUID();
    await dbCtx.handle.db
      .insertInto("subtitle_artifacts")
      .values({
        id: originalId,
        media_file_asset_id: mediaAssetId,
        language: "en",
        forced: 0,
        hearing_impaired: 0,
        kind: "external",
        origin: "original",
        parent_artifact_id: null,
        path: originalPath,
        stream_index: null,
        provider: null,
        score: 70,
        format: "srt",
        superseded_at: null,
        created_at: nowIso(),
      })
      .execute();

    const translated = await engine.translate(originalId, "nl", async (text) =>
      text.replace("Hello", "Hallo")
    );
    expect(translated.origin).toBe("translated");
    expect(translated.parent_artifact_id).toBe(originalId);
    expect(translated.language).toBe("nl");
    expect(await fsp.readFile(translated.path!, "utf8")).toContain("Hallo");
    // the ONLY original is untouched (never silently overwritten)
    expect(await fsp.readFile(originalPath, "utf8")).toContain("Hello");
    const original = await dbCtx.handle.db
      .selectFrom("subtitle_artifacts")
      .selectAll()
      .where("id", "=", originalId)
      .executeTakeFirstOrThrow();
    expect(original.superseded_at).toBeNull();
  });

  it("bounds translation targets and generated output before publication", async () => {
    const engine = new SubtitleEngine(dbCtx.handle.db, undefined, testWriteAuthorizer());
    const originalPath = path.join(tmp, "Show - S01E05 - Title - WEBDL-1080p.en.srt");
    const originalText = "1\n00:00:01,000 --> 00:00:02,000\nHello\n";
    await fsp.writeFile(originalPath, originalText);
    const originalId = randomUUID();
    await dbCtx.handle.db
      .insertInto("subtitle_artifacts")
      .values({
        id: originalId,
        media_file_asset_id: mediaAssetId,
        language: "en",
        forced: 0,
        hearing_impaired: 0,
        kind: "external",
        origin: "original",
        parent_artifact_id: null,
        path: originalPath,
        stream_index: null,
        provider: null,
        score: 70,
        format: "srt",
        superseded_at: null,
        created_at: nowIso(),
      })
      .execute();

    await expect(
      engine.translate(originalId, "../nl", async () => "not published")
    ).rejects.toThrow(/safe for a library filename/);
    await expect(engine.translate(originalId, "en", async () => "same language")).rejects.toThrow(
      /must differ/
    );
    await expect(engine.translate(originalId, "nl", async () => "")).rejects.toThrow(/empty/);
    await expect(
      engine.translate(originalId, "nl", async () => "x".repeat(MAX_SUBTITLE_BYTES + 1))
    ).rejects.toThrow(/16 MiB safety limit/);

    expect(await fsp.readFile(originalPath, "utf8")).toBe(originalText);
    expect(
      await dbCtx.handle.db
        .selectFrom("subtitle_artifacts")
        .where("media_file_asset_id", "=", mediaAssetId)
        .selectAll()
        .execute()
    ).toHaveLength(1);
  });

  it("rejects source drift during translation and only accepts active external artifacts", async () => {
    const engine = new SubtitleEngine(dbCtx.handle.db, undefined, testWriteAuthorizer());
    const originalPath = path.join(tmp, "Show - S01E05 - Title - WEBDL-1080p.en.srt");
    await fsp.writeFile(originalPath, "1\n00:00:01,000 --> 00:00:02,000\nHello\n");
    const originalId = randomUUID();
    await dbCtx.handle.db
      .insertInto("subtitle_artifacts")
      .values({
        id: originalId,
        media_file_asset_id: mediaAssetId,
        language: "en",
        forced: 0,
        hearing_impaired: 0,
        kind: "external",
        origin: "original",
        parent_artifact_id: null,
        path: originalPath,
        stream_index: null,
        provider: null,
        score: 70,
        format: "srt",
        superseded_at: null,
        created_at: nowIso(),
      })
      .execute();

    await expect(
      engine.translate(originalId, "nl", async (text) => {
        await fsp.writeFile(originalPath, "drifted source");
        return text.replace("Hello", "Hallo");
      })
    ).rejects.toThrow(/changed during translation/);
    expect(
      await dbCtx.handle.db
        .selectFrom("subtitle_artifacts")
        .where("media_file_asset_id", "=", mediaAssetId)
        .selectAll()
        .execute()
    ).toHaveLength(1);
    expect((await fsp.readdir(tmp)).some((name) => name.includes(".translated."))).toBe(false);

    await dbCtx.handle.db
      .updateTable("subtitle_artifacts")
      .set({ superseded_at: nowIso() })
      .where("id", "=", originalId)
      .execute();
    await expect(engine.translate(originalId, "nl", async () => "not published")).rejects.toThrow(
      /not active/
    );
  });

  it("recycles an existing translated target and supersedes its active artifact", async () => {
    const recycleBin = testRecycler(new RecycleBin(dbCtx.handle.db, path.join(tmp, "recycle")));
    const engine = new SubtitleEngine(dbCtx.handle.db, recycleBin, testWriteAuthorizer());
    const originalPath = path.join(tmp, "Show - S01E05 - Title - WEBDL-1080p.en.srt");
    const targetPath = path.join(tmp, "Show - S01E05 - Title - WEBDL-1080p.nl.translated.srt");
    await fsp.writeFile(originalPath, "1\n00:00:01,000 --> 00:00:02,000\nHello\n");
    await fsp.writeFile(targetPath, "old translation");
    const originalId = randomUUID();
    const oldTranslationId = randomUUID();
    await dbCtx.handle.db
      .insertInto("subtitle_artifacts")
      .values([
        {
          id: originalId,
          media_file_asset_id: mediaAssetId,
          language: "en",
          forced: 0,
          hearing_impaired: 0,
          kind: "external",
          origin: "original",
          parent_artifact_id: null,
          path: originalPath,
          stream_index: null,
          provider: null,
          score: 70,
          format: "srt",
          superseded_at: null,
          created_at: nowIso(),
        },
        {
          id: oldTranslationId,
          media_file_asset_id: mediaAssetId,
          language: "nl",
          forced: 0,
          hearing_impaired: 0,
          kind: "external",
          origin: "translated",
          parent_artifact_id: originalId,
          path: targetPath,
          stream_index: null,
          provider: null,
          score: null,
          format: "srt",
          superseded_at: null,
          created_at: nowIso(),
        },
      ])
      .execute();

    const translated = await engine.translate(originalId, "nl", async (text) =>
      text.replace("Hello", "Hallo")
    );
    expect(translated.path).toBe(targetPath);
    expect(await fsp.readFile(targetPath, "utf8")).toContain("Hallo");
    expect(await fsp.readFile(originalPath, "utf8")).toContain("Hello");
    expect(await dbCtx.handle.db.selectFrom("recycle_items").selectAll().execute()).toHaveLength(1);
    const oldRow = await dbCtx.handle.db
      .selectFrom("subtitle_artifacts")
      .selectAll()
      .where("id", "=", oldTranslationId)
      .executeTakeFirstOrThrow();
    expect(oldRow.superseded_at).not.toBeNull();
  });

  it("V3-C1: fails closed (no library write) when the FILESYSTEM_WRITE authorizer denies", async () => {
    // deny-all runtime mode → the injected authorizer yields null for every effect class
    const engine = new SubtitleEngine(dbCtx.handle.db, undefined, async () => null);
    const embeddedId = randomUUID();
    await dbCtx.handle.db
      .insertInto("subtitle_artifacts")
      .values({
        id: embeddedId,
        media_file_asset_id: mediaAssetId,
        language: "en",
        forced: 0,
        hearing_impaired: 0,
        kind: "embedded",
        origin: "original",
        parent_artifact_id: null,
        path: null,
        stream_index: 2,
        provider: null,
        score: null,
        format: null,
        superseded_at: null,
        created_at: nowIso(),
      })
      .execute();

    let runnerCalled = false;
    await expect(
      engine.extractEmbedded(embeddedId, mediaPath, async (_m, _s, out) => {
        runnerCalled = true;
        await fsp.writeFile(out, "should never be written");
      })
    ).rejects.toThrow(/not authorized/i);
    // the runner never ran → NOTHING was written to the library, and no artifact row was recorded
    expect(runnerCalled).toBe(false);
    const rows = await dbCtx.handle.db
      .selectFrom("subtitle_artifacts")
      .selectAll()
      .where("origin", "=", "extracted")
      .execute();
    expect(rows.length).toBe(0);
  });
});

describe("opensubtitles adapter", () => {
  let server: http.Server;
  let base: string;
  let dbCtx: TestDbContext;

  beforeEach(async () => {
    dbCtx = await createSqliteTestDb();
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname === "/api/v1/subtitles") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            data: [
              {
                attributes: {
                  language: "en",
                  release: "Show.S01E05.1080p.WEB-DL",
                  hearing_impaired: true,
                  foreign_parts_only: false,
                  moviehash_match: true,
                  files: [{ file_id: 991 }],
                },
              },
            ],
          })
        );
      } else if (url.pathname === "/api/v1/download") {
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ link: `${base}/files/991.srt` }));
      } else if (url.pathname === "/files/991.srt") {
        res.writeHead(200).end("1\n00:00:01,000 --> 00:00:02,000\nHi\n");
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(async () => {
    await dbCtx.cleanup();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it("maps the REST v1 shapes including flags and hash match, and resolves downloads", async () => {
    const http2 = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });
    const adapter = new OpenSubtitlesAdapter(http2, { apiKey: "k", baseUrl: `${base}/api/v1` });
    const results = await adapter.search({
      mediaTitle: "Show",
      season: 1,
      episode: 5,
      languages: ["en"],
      fileHash: "0123456789abcdef",
    });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      language: "en",
      hearingImpaired: true,
      hashMatch: true,
      downloadRef: "991",
    });
    const payload = await adapter.download("991");
    expect(Buffer.from(payload).toString()).toContain("Hi");
  });

  it("ignores an unsolicited provider hash-match flag when no measured hash query was supplied", async () => {
    const http2 = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });
    const adapter = new OpenSubtitlesAdapter(http2, { apiKey: "k", baseUrl: `${base}/api/v1` });
    const results = await adapter.search({
      mediaTitle: "Show",
      season: 1,
      episode: 5,
      languages: ["en"],
    });
    expect(results[0]?.hashMatch).toBe(false);
  });

  it("does not let a provider-controlled temporary link use a private-host exception", async () => {
    const api: HttpRequester = {
      async request(rawUrl) {
        const body = Buffer.from(JSON.stringify({ link: "http://127.0.0.1/internal-subtitle" }));
        return {
          statusCode: 200,
          headers: {},
          body,
          url: String(rawUrl),
          text: () => body.toString("utf8"),
          json: () => JSON.parse(body.toString("utf8")),
        } satisfies SafeResponse;
      },
    };
    const publicOnly = new SafeHttpClient({ allowPrivateHosts: [], retries: 0 });
    const adapter = new OpenSubtitlesAdapter(api, { apiKey: "k" }, publicOnly);

    await expect(adapter.download("991")).rejects.toThrow(/private|blocked/i);
  });
});
