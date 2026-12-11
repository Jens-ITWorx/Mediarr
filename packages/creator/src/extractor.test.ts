import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyExtractorError, isTransient } from "./extractor.js";
import { YtDlpExtractor, type YtDlpRunner } from "./ytdlp.js";

describe("classifyExtractorError — never a catch-all", () => {
  it("maps stderr to stable failure kinds", () => {
    expect(classifyExtractorError("ERROR: Private video. Sign in to confirm your age", 1)).toBe("auth-required");
    expect(classifyExtractorError("ERROR: Video unavailable. This video has been removed by the uploader", 1)).toBe("deleted");
    expect(classifyExtractorError("This video is not available in your country", 1)).toBe("geo-restricted");
    expect(classifyExtractorError("HTTP Error 429: Too Many Requests", 1)).toBe("rate-limited");
    expect(classifyExtractorError("Please use a PO Token provider", 1)).toBe("po-token-required");
    expect(classifyExtractorError("ERROR: Unsupported URL", 1)).toBe("extractor-unsupported");
    expect(classifyExtractorError("connection reset; incomplete", 1)).toBe("download-interrupted");
  });
  it("classifies retryability correctly", () => {
    expect(isTransient("rate-limited")).toBe(true);
    expect(isTransient("temporarily-unavailable")).toBe(true);
    expect(isTransient("deleted")).toBe(false);
    expect(isTransient("auth-required")).toBe(false);
  });
});

describe("YtDlpExtractor — SAFE spawn (arg arrays) + provider-evidence content kinds", () => {
  const capturedArgs: string[][] = [];
  const runner = (out: Record<string, string>): YtDlpRunner => async (args) => {
    capturedArgs.push(args);
    if (args.includes("--version")) return { stdout: "2026.03.01", stderr: "", code: 0 };
    if (args.includes("--flat-playlist")) return { stdout: out.list ?? "{}", stderr: "", code: 0 };
    return { stdout: out.probe ?? "{}", stderr: "", code: 0 };
  };

  beforeEach(() => (capturedArgs.length = 0));

  it("passes arguments as an array (no shell string) so hostile input cannot inject commands", async () => {
    const ext = new YtDlpExtractor(runner({ list: '{"entries":[]}' }));
    await ext.listSource("https://youtube.com/@x; rm -rf /");
    // the URL is a single argv element — never concatenated into a shell command
    const listArgs = capturedArgs.find((a) => a.includes("--flat-playlist"))!;
    expect(listArgs[listArgs.length - 1]).toBe("https://youtube.com/@x; rm -rf /");
    expect(listArgs.some((a) => a.includes("&&") || a.includes("|"))).toBe(false);
  });

  it("derives content kind from URL/live_status evidence, not duration", async () => {
    const list = JSON.stringify({
      entries: [
        { id: "normal12345", title: "Normal", webpage_url: "https://youtube.com/watch?v=normal12345", duration: 30, live_status: "not_live" },
        { id: "short123456", title: "A Short", url: "https://youtube.com/shorts/short123456", duration: 600 },
        { id: "livestream1", title: "Live", webpage_url: "https://youtube.com/watch?v=livestream1", live_status: "is_live" },
      ],
    });
    const items = await new YtDlpExtractor(runner({ list })).listSource("https://youtube.com/@x");
    expect(items.find((i) => i.providerMediaId === "normal12345")?.contentKind).toBe("video"); // 30s but NOT a short
    expect(items.find((i) => i.providerMediaId === "short123456")?.contentKind).toBe("short"); // /shorts/ URL, despite 600s
    expect(items.find((i) => i.providerMediaId === "livestream1")?.contentKind).toBe("livestream");
  });

  it("extracts the actual nested Blender tab video instead of its channel identity", async () => {
    // Minimal shape captured from official yt-dlp 2026.10.26, playlist-end=1, Blender channel.
    const list = JSON.stringify({ _type: "playlist", id: "UCSMOQeBJ2RAnuFungnQOxLg", entries: [{
      _type: "playlist", id: "UCSMOQeBJ2RAnuFungnQOxLg", title: "Blender - Videos",
      webpage_url: "https://www.youtube.com/channel/UCSMOQeBJ2RAnuFungnQOxLg/videos",
      entries: [{ _type: "url", id: "mHrHLqQj7Ts", title: "Making of: The Blender Open Movies Exhibition", url: "https://www.youtube.com/watch?v=mHrHLqQj7Ts" }],
    }] });
    const items = await new YtDlpExtractor(runner({ list })).listSource("https://www.youtube.com/channel/UCSMOQeBJ2RAnuFungnQOxLg", { offset: 1, limit: 1 });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ providerMediaId: "mHrHLqQj7Ts", url: "https://www.youtube.com/watch?v=mHrHLqQj7Ts" });
    expect(capturedArgs[0]?.at(-1)).toBe("https://www.youtube.com/channel/UCSMOQeBJ2RAnuFungnQOxLg/videos");
    expect(capturedArgs[0]).toEqual(expect.arrayContaining(["--playlist-start", "2", "--playlist-end", "2"]));
  });

  it("normalizes only bare YouTube channel roots and preserves explicit tabs and item sources", async () => {
    const ext = new YtDlpExtractor(runner({ list: '{"entries":[]}' }));
    for (const locator of ["https://youtube.com/@BlenderOfficial", "https://youtube.com/c/Blender", "https://youtube.com/user/BlenderFoundation", "https://youtube.com/@日本語", "https://youtube.com/@foo·bar", "https://youtube.com/@%E6%97%A5%E6%9C%AC%E8%AA%9E"])
      await ext.listSource(locator);
    expect(capturedArgs.slice(0, 6).map((a) => a.at(-1))).toEqual(["https://youtube.com/@BlenderOfficial/videos", "https://youtube.com/c/Blender/videos", "https://youtube.com/user/BlenderFoundation/videos", "https://youtube.com/@%E6%97%A5%E6%9C%AC%E8%AA%9E/videos", "https://youtube.com/@foo%C2%B7bar/videos", "https://youtube.com/@%E6%97%A5%E6%9C%AC%E8%AA%9E/videos"]);
    const unchanged = ["https://youtube.com/@BlenderOfficial/streams", "https://youtube.com/@BlenderOfficial/shorts", "https://youtube.com/@BlenderOfficial/videos", "https://youtube.com/watch?v=YE7VzlLtp-4", "https://youtube.com/playlist?list=PLfixture", "https://youtube.com/live/YE7VzlLtp-4"];
    for (const locator of unchanged) await ext.listSource(locator);
    expect(capturedArgs.slice(6).map((a) => a.at(-1))).toEqual(unchanged);
  });

  it("fails closed when a nonempty YouTube listing contains only collection identities", async () => {
    for (const entry of [
      { _type: "playlist", id: "UCSMOQeBJ2RAnuFungnQOxLg", webpage_url: "https://youtube.com/channel/UCSMOQeBJ2RAnuFungnQOxLg/videos" },
      { _type: "url", id: "UCSMOQeBJ2RAnuFungnQOxLg", url: "https://youtube.com/channel/UCSMOQeBJ2RAnuFungnQOxLg" },
      { _type: "url", id: "PLfixture12345", url: "https://youtube.com/playlist?list=PLfixture12345" },
      { _type: "url", id: "YE7VzlLtp-4", url: "https://youtube.com/watch?v=mHrHLqQj7Ts" },
      { _type: "url", id: 12345678901 },
    ]) {
      const ext = new YtDlpExtractor(runner({ list: JSON.stringify({ entries: [entry] }) }));
      await expect(ext.listSource("https://youtube.com/@BlenderOfficial")).rejects.toMatchObject({ kind: "extractor-regression" });
    }
  });

  it("canonicalizes an id-only YouTube leaf without reusing a bare id as a URL", async () => {
    const ext = new YtDlpExtractor(runner({ list: JSON.stringify({ entries: [{ _type: "url", id: "YE7VzlLtp-4", webpage_url: "YE7VzlLtp-4" }] }) }));
    expect(await ext.listSource("https://youtube.com/@BlenderOfficial")).toMatchObject([{ providerMediaId: "YE7VzlLtp-4", url: "https://www.youtube.com/watch?v=YE7VzlLtp-4" }]);
  });

  it("keeps generic UUID/numeric media identities and excludes typed collection leaves", async () => {
    const ext = new YtDlpExtractor(runner({ list: JSON.stringify({ entries: [
      { _type: "url", id: "5bfb1b38-80ad-4b15-923f-cdd82bc1bd9e", url: "https://peertube.example/w/5bfb1b38-80ad-4b15-923f-cdd82bc1bd9e" },
      { _type: "url", id: "123456789", url: "https://www.twitch.tv/videos/123456789", live_status: "was_live" },
      { _type: "playlist", id: "collection", url: "https://peertube.example/c/collection" },
    ] }) }));
    const items = await ext.listSource("https://peertube.example/c/fixture");
    expect(items.map((i) => i.providerMediaId)).toEqual(["5bfb1b38-80ad-4b15-923f-cdd82bc1bd9e", "123456789"]);
    expect(items[1]?.contentKind).toBe("vod");
  });

  it("reports capabilities with the runtime version (provenance)", async () => {
    const caps = await new YtDlpExtractor(runner({})).capabilities();
    expect(caps.reachable).toBe(true);
    expect(caps.version).toBe("2026.03.01");
  });
});

describe("YtDlpExtractor.download — locates the staged media by safe provider id", () => {
  let tmp: string;
  beforeEach(() => (tmp = mkdtempSync(path.join(tmpdir(), "mediarr-yt-"))));
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("returns the staged media + sidecars produced under the id template", async () => {
    const runner: YtDlpRunner = async (args) => {
      if (args.includes("--version")) return { stdout: "2026.03.01", stderr: "", code: 0 };
      // simulate yt-dlp writing files + printing the id
      writeFileSync(path.join(tmp, "vid1.mp4"), "video");
      writeFileSync(path.join(tmp, "vid1.info.json"), "{}");
      return { stdout: "vid1", stderr: "", code: 0 };
    };
    const res = await new YtDlpExtractor(runner).download({ url: "https://youtube.com/watch?v=vid1", formatSelector: "best", stagingDir: tmp, assets: { infoJson: true } });
    expect(path.basename(res.mediaFile)).toBe("vid1.mp4");
    expect(res.sidecars.map((s) => s.kind)).toContain("info-json");
    expect(res.extractorVersion).toBe("2026.03.01");
  });

  it("records a live stream from its start with a long timeout only when asked (TODO 347)", async () => {
    const calls: { args: string[]; timeoutMs: number | undefined }[] = [];
    const runner: YtDlpRunner = async (args, options) => {
      if (args.includes("--version")) return { stdout: "2026.03.01", stderr: "", code: 0 };
      calls.push({ args, timeoutMs: options?.timeoutMs });
      writeFileSync(path.join(tmp, "live1.mp4"), "video");
      return { stdout: "live1", stderr: "", code: 0 };
    };
    const extractor = new YtDlpExtractor(runner);
    await extractor.download({ url: "https://youtube.com/watch?v=live1", formatSelector: "best", stagingDir: tmp, live: true });
    await extractor.download({ url: "https://youtube.com/watch?v=live1", formatSelector: "best", stagingDir: tmp });
    expect(calls[0]!.args).toEqual(expect.arrayContaining(["--live-from-start", "--wait-for-video", "60"]));
    expect(calls[0]!.timeoutMs).toBe(12 * 60 * 60 * 1000);
    expect(calls[1]!.args).not.toContain("--live-from-start");
  });
});
