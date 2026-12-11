import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import type { HttpRequester, SafeRequestOptions, SafeResponse } from "@mediarr/networking";
import {
  compareYtDlpVersions,
  sumsEntryFor,
  YTDLP_AUTO_UPDATE_SETTING,
  YTDLP_RELEASE_API,
  YtDlpUpdateService,
  type YtDlpCommandRunner,
} from "./ytdlpUpdate.js";

const BUNDLED = "2026.08.19";
const LATEST = "2026.10.20";
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const binaryFor = (version: string) => Buffer.from(`#!/usr/bin/env python3\n# fake yt-dlp ${version}\n`);
const releaseUrl = (tag: string, name: string) =>
  `https://github.com/yt-dlp/yt-dlp/releases/download/${tag}/${name}`;

function response(url: string, statusCode: number, body: Buffer | string, headers: SafeResponse["headers"] = {}): SafeResponse {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
  return {
    statusCode,
    headers,
    body: buffer,
    url,
    text: () => buffer.toString("utf8"),
    json: () => JSON.parse(buffer.toString("utf8")) as unknown,
  };
}

interface FakeRelease {
  tag: string;
  prerelease?: boolean;
  binary?: Buffer;
  sums?: string;
}

/** GitHub fake: the API answers the release; github.com redirects each asset to the asset CDN. */
function fakeGitHub(release: FakeRelease) {
  const requests: { url: string; options: SafeRequestOptions | undefined }[] = [];
  const binary = release.binary ?? binaryFor(release.tag);
  const sums = release.sums ?? `${sha(binary)}  yt-dlp\n${"0".repeat(64)}  yt-dlp.exe\n`;
  const http: HttpRequester = {
    async request(raw, options) {
      const url = String(raw);
      requests.push({ url, options });
      if (url === YTDLP_RELEASE_API)
        return response(url, 200, JSON.stringify({
          tag_name: release.tag,
          draft: false,
          prerelease: release.prerelease ?? false,
          assets: ["yt-dlp", "yt-dlp.exe", "SHA2-256SUMS"].map((name) => ({
            name,
            size: name === "yt-dlp" ? binary.length : 100,
            browser_download_url: releaseUrl(release.tag, name),
          })),
        }));
      if (url.startsWith("https://github.com/"))
        return response(url, 302, "", { location: `https://release-assets.githubusercontent.com/asset/${path.basename(url)}` });
      if (url === "https://release-assets.githubusercontent.com/asset/yt-dlp") return response(url, 200, binary);
      if (url === "https://release-assets.githubusercontent.com/asset/SHA2-256SUMS") return response(url, 200, sums);
      return response(url, 404, "");
    },
  };
  return { http, requests };
}

/** Spawn fake: the bundled command reports BUNDLED; python3 <file> reports the version in the file. */
function fakeSpawn(options: { smokeFails?: boolean } = {}) {
  const calls: { command: string; args: string[] }[] = [];
  const run: YtDlpCommandRunner = async (command, args) => {
    calls.push({ command, args });
    if (command === "bundled-yt-dlp") return { stdout: `${BUNDLED}\n`, stderr: "", code: 0 };
    if (command !== "python3") throw new Error("ENOENT");
    if (options.smokeFails) return { stdout: "", stderr: "SyntaxError: bad zip", code: 1 };
    const match = /fake yt-dlp (\S+)/.exec(readFileSync(args[0]!, "utf8"));
    return { stdout: `${match?.[1] ?? "?"}\n`, stderr: "", code: 0 };
  };
  return { run, calls };
}

describe("yt-dlp version helpers", () => {
  it("compares date versions numerically and reads the exact SUMS entry", () => {
    expect(compareYtDlpVersions("2026.08.19", "2026.10.20")).toBeLessThan(0);
    expect(compareYtDlpVersions("2026.08.19.1", "2026.08.19")).toBeGreaterThan(0);
    const sums = `${"a".repeat(64)}  yt-dlp.exe\n${"b".repeat(64)} *yt-dlp\n${"c".repeat(64)}  yt-dlp_linux\n`;
    expect(sumsEntryFor(sums, "yt-dlp")).toBe("b".repeat(64));
    expect(sumsEntryFor(sums, "yt-dlp_macos")).toBeNull();
  });
});

describe.each(await testDialects())("yt-dlp weekly update ($name)", ({ create }) => {
  let ctx: TestDbContext;
  let dataDir: string;
  beforeEach(async () => {
    ctx = await create();
    dataDir = mkdtempSync(path.join(tmpdir(), "mediarr-ytdlp-"));
  });
  afterEach(async () => {
    await ctx.cleanup();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const service = (http: HttpRequester, run: YtDlpCommandRunner) =>
    new YtDlpUpdateService({ db: ctx.handle.db, http, run, dataDir, bundledCommand: "bundled-yt-dlp", python: "python3" });

  it("installs a verified, smoke-tested release and resolves it for every call", async () => {
    const github = fakeGitHub({ tag: LATEST });
    const spawn = fakeSpawn();
    const updates = service(github.http, spawn.run);
    expect((await updates.resolve()).source).toBe("bundled");

    expect(await updates.runUpdate()).toEqual({ result: "installed", version: LATEST });
    const target = path.join(updates.updatesDir, `yt-dlp-${LATEST}`);
    expect(readFileSync(target)).toEqual(binaryFor(LATEST));
    // redirects stayed on GitHub release hosts, size-capped and manual
    const downloads = github.requests.filter((r) => r.url !== YTDLP_RELEASE_API);
    expect(downloads.every((r) => r.options?.redirect === "manual" && (r.options.maxResponseBytes ?? 0) <= 50 * 1024 * 1024)).toBe(true);
    // the smoke test ran the staged file with the bundled wrapper's safe flags
    const smoke = spawn.calls.find((c) => c.command === "python3")!;
    expect(smoke.args.slice(1)).toEqual(["--ignore-config", "--js-runtimes", "node", "--no-remote-components", "--version"]);

    const resolved = await updates.resolve();
    expect(resolved).toMatchObject({ source: "updated", version: LATEST, command: "python3", path: target });
    const state = await updates.state();
    expect(state).toMatchObject({ lastResult: "installed", lastError: null, latestSeen: LATEST });
    expect(state.installed).toMatchObject({ version: LATEST, sha256: sha(binaryFor(LATEST)), smokeTestPassed: true });
    expect(state.lastCheckAt).not.toBeNull();
  });

  it("does nothing when the latest tag is already active", async () => {
    const updates = service(fakeGitHub({ tag: LATEST }).http, fakeSpawn().run);
    await updates.runUpdate();
    const github = fakeGitHub({ tag: LATEST });
    const again = service(github.http, fakeSpawn().run);
    expect(await again.runUpdate()).toEqual({ result: "current", version: LATEST });
    expect(github.requests.map((r) => r.url)).toEqual([YTDLP_RELEASE_API]);
    // a release that is not newer than the bundled binary is also current
    const old = fakeGitHub({ tag: BUNDLED });
    expect((await service(old.http, fakeSpawn().run).runUpdate()).result).toBe("current");
    expect(old.requests).toHaveLength(1);
  });

  it("refuses a checksum mismatch and keeps the previous good state", async () => {
    const updates = service(fakeGitHub({ tag: LATEST }).http, fakeSpawn().run);
    await updates.runUpdate();
    const before = await updates.state();
    const next = "2026.10.27";
    const tampered = service(fakeGitHub({ tag: next, sums: `${"f".repeat(64)}  yt-dlp\n` }).http, fakeSpawn().run);
    const result = await tampered.runUpdate();
    expect(result.result).toBe("failed");
    expect(result.error).toMatch(/checksum mismatch/);
    const after = await tampered.state();
    expect(after.installed).toEqual(before.installed);
    expect(after).toMatchObject({ lastResult: "failed" });
    expect(readFileSync(path.join(tampered.updatesDir, `yt-dlp-${LATEST}`))).toEqual(binaryFor(LATEST));
    expect(readdirSync(tampered.updatesDir)).toEqual([`yt-dlp-${LATEST}`]);
    expect((await tampered.resolve()).version).toBe(LATEST);
  });

  it("refuses a release whose smoke test fails and leaves no staged file", async () => {
    const updates = service(fakeGitHub({ tag: LATEST }).http, fakeSpawn({ smokeFails: true }).run);
    const result = await updates.runUpdate();
    expect(result.result).toBe("failed");
    expect(result.error).toMatch(/smoke test failed/);
    expect((await updates.state()).installed).toBeNull();
    expect(existsSync(path.join(updates.updatesDir, `yt-dlp-${LATEST}`))).toBe(false);
    expect(readdirSync(updates.updatesDir)).toEqual([]);
    expect((await updates.resolve()).source).toBe("bundled");
  });

  it("refuses a smoke test that reports a different version than the release tag", async () => {
    const updates = service(fakeGitHub({ tag: LATEST, binary: binaryFor("2026.01.01") }).http, fakeSpawn().run);
    expect((await updates.runUpdate()).result).toBe("failed");
    expect((await updates.resolve()).source).toBe("bundled");
  });

  it("falls back to the bundled binary when the file is missing or its hash changed", async () => {
    const updates = service(fakeGitHub({ tag: LATEST }).http, fakeSpawn().run);
    await updates.runUpdate();
    const target = path.join(updates.updatesDir, `yt-dlp-${LATEST}`);
    // same size, restored mtime: still caught, because the file is hashed on every resolve
    const original = statSync(target);
    writeFileSync(target, Buffer.alloc(original.size, 0x41));
    utimesSync(target, original.atime, original.mtime);
    expect(await updates.resolve()).toMatchObject({ source: "bundled", path: null });
    writeFileSync(target, "#!/bin/sh\necho planted\n");
    expect(await updates.resolve()).toMatchObject({ source: "bundled", command: "bundled-yt-dlp", version: BUNDLED, path: null });
    rmSync(target);
    expect((await updates.resolve()).source).toBe("bundled");
  });

  it("keeps the previous update for one step of rollback", async () => {
    const first = service(fakeGitHub({ tag: LATEST }).http, fakeSpawn().run);
    await first.runUpdate();
    const next = "2026.10.27";
    const second = service(fakeGitHub({ tag: next }).http, fakeSpawn().run);
    expect((await second.runUpdate()).result).toBe("installed");
    const state = await second.state();
    expect(state.previous?.version).toBe(LATEST);
    // each release keeps its own file: the one a running yt-dlp may hold open is never rewritten
    expect(readFileSync(path.join(second.updatesDir, `yt-dlp-${LATEST}`))).toEqual(binaryFor(LATEST));
    expect(readdirSync(second.updatesDir).sort()).toEqual([`yt-dlp-${LATEST}`, `yt-dlp-${next}`].sort());
    // the current file is damaged: the verified previous copy is used before the bundled one
    writeFileSync(path.join(second.updatesDir, `yt-dlp-${next}`), "corrupt");
    expect(await second.resolve()).toMatchObject({ source: "previous", version: LATEST });
    // a third release prunes the file that is neither current nor previous
    writeFileSync(path.join(second.updatesDir, `yt-dlp-${next}`), binaryFor(next));
    const third = "2026.11.03";
    expect((await service(fakeGitHub({ tag: third }).http, fakeSpawn().run).runUpdate()).result).toBe("installed");
    expect(readdirSync(second.updatesDir).sort()).toEqual([`yt-dlp-${next}`, `yt-dlp-${third}`].sort());
  });

  it("skips prereleases without downloading anything", async () => {
    const github = fakeGitHub({ tag: LATEST, prerelease: true });
    const updates = service(github.http, fakeSpawn().run);
    expect((await updates.runUpdate()).result).toBe("skipped-prerelease");
    expect(github.requests.map((r) => r.url)).toEqual([YTDLP_RELEASE_API]);
    expect((await updates.state()).installed).toBeNull();
  });

  it("makes no request while automatic updates are off, but Update now still runs", async () => {
    await ctx.handle.db
      .insertInto("app_settings")
      .values({ key: YTDLP_AUTO_UPDATE_SETTING, value: "0", updated_at: nowIso() })
      .execute();
    const github = fakeGitHub({ tag: LATEST });
    const updates = service(github.http, fakeSpawn().run);
    expect(await updates.autoUpdateEnabled()).toBe(false);
    expect((await updates.runUpdate()).result).toBe("disabled");
    expect(github.requests).toHaveLength(0);
    expect((await updates.runUpdate({ manual: true })).result).toBe("installed");
  });

  it("defaults automatic updates to on and refuses downloads off GitHub release hosts", async () => {
    const github = fakeGitHub({ tag: LATEST });
    const hostile: HttpRequester = {
      async request(raw, options) {
        const url = String(raw);
        if (url.startsWith("https://github.com/"))
          return response(url, 302, "", { location: "https://evil.example/yt-dlp" });
        return github.http.request(raw, options);
      },
    };
    const updates = service(hostile, fakeSpawn().run);
    expect(await updates.autoUpdateEnabled()).toBe(true);
    const result = await updates.runUpdate();
    expect(result.result).toBe("failed");
    expect(result.error).toMatch(/refusing yt-dlp download from evil\.example/);
  });
});
