import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { isYtDlpVersion, spawnRunner, type YtDlpCommand } from "@mediarr/creator";
import { nowIso, type Db } from "@mediarr/database";
import type { HttpRequester, SafeResponse } from "@mediarr/networking";

/**
 * yt-dlp version strategy (master TODO 317, owner decision 2026-10-28). The container ships a
 * pinned, checksum-verified yt-dlp. Once a week Mediarr installs the latest STABLE GitHub release
 * into appdata: the asset must match the release's SHA2-256SUMS line for that exact name, and the
 * staged file must answer `--version` with the release tag before it is renamed into place. On any
 * failure the previous good state is kept, and the resolver falls back to the bundled binary
 * whenever the installed file is missing, its bytes no longer match the recorded sha256, or its
 * smoke test did not pass.
 */
export const YTDLP_AUTO_UPDATE_SETTING = "creator.ytdlp.autoUpdate";
export const YTDLP_UPDATE_STATE_SETTING = "creator.ytdlp.update";
export const YTDLP_RELEASE_API = "https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest";
/** The official architecture-independent Unix zipimport artifact (scripts/install-yt-dlp.sh). */
export const YTDLP_ASSET_NAME = "yt-dlp";
export const YTDLP_SUMS_ASSET_NAME = "SHA2-256SUMS";
/**
 * Each release lives in its own file (`yt-dlp-<version>`). A running yt-dlp is a zipimport archive
 * that Python re-opens by path for lazy imports, so a file in use is never renamed over or rewritten:
 * an update only adds a new file and moves the recorded pointer.
 */
const versionedName = (version: string) => `${YTDLP_ASSET_NAME}-${version}`;
/** Only an exact date-shaped version may name a file (no whitespace, separators or dots runs). */
const fileSafeVersion = (version: string) => isYtDlpVersion(version) && version === version.trim();
const MAX_BINARY_BYTES = 50 * 1024 * 1024;
const MAX_SUMS_BYTES = 256 * 1024;
const MAX_RELEASE_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const SMOKE_TIMEOUT_MS = 30_000;
/** GitHub release downloads redirect from github.com to one of its asset CDNs; nothing else. */
const DOWNLOAD_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);
/** The bundled wrapper (docker/yt-dlp.sh) runs the zipimport with these flags; the update matches. */
const SAFE_FLAGS = ["--ignore-config", "--js-runtimes", "node", "--no-remote-components"] as const;

export type YtDlpCommandRunner = (
  command: string,
  args: string[],
  opts?: { timeoutMs?: number }
) => Promise<{ stdout: string; stderr: string; code: number | null }>;

export interface InstalledYtDlp {
  version: string;
  sha256: string;
  installedAt: string;
  smokeTestPassed: boolean;
}

export type YtDlpUpdateResult =
  | "installed"
  | "current"
  | "skipped-prerelease"
  | "disabled"
  | "failed";

export interface YtDlpUpdateState {
  installed: InstalledYtDlp | null;
  previous: InstalledYtDlp | null;
  lastCheckAt: string | null;
  lastResult: YtDlpUpdateResult | null;
  lastError: string | null;
  latestSeen: string | null;
}

export interface YtDlpResolved extends YtDlpCommand {
  source: "updated" | "previous" | "bundled";
  version: string | null;
  path: string | null;
}

const EMPTY_STATE: YtDlpUpdateState = {
  installed: null,
  previous: null,
  lastCheckAt: null,
  lastResult: null,
  lastError: null,
  latestSeen: null,
};

export const defaultCommandRunner: YtDlpCommandRunner = (command, args, opts) =>
  spawnRunner(command)(args, opts);

/** Numeric comparison of date-shaped versions (2026.08.19 < 2026.08.19.1 < 2026.09.01). */
export function compareYtDlpVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** The sha256 the SUMS file names for exactly this asset (`<hex>  <name>` or `<hex> *<name>`). */
export function sumsEntryFor(sums: string, assetName: string): string | null {
  for (const line of sums.split(/\r?\n/)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (match && match[2] === assetName) return match[1]!.toLowerCase();
  }
  return null;
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function parseInstalled(raw: unknown): InstalledYtDlp | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (
    typeof value.version !== "string" ||
    !isYtDlpVersion(value.version) ||
    typeof value.sha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(value.sha256) ||
    typeof value.installedAt !== "string"
  )
    return null;
  return {
    version: value.version,
    sha256: value.sha256,
    installedAt: value.installedAt,
    smokeTestPassed: value.smokeTestPassed === true,
  };
}

const RESULTS: readonly YtDlpUpdateResult[] = [
  "installed",
  "current",
  "skipped-prerelease",
  "disabled",
  "failed",
];

export class YtDlpUpdateService {
  readonly updatesDir: string;
  readonly #db: Db;
  readonly #http: HttpRequester;
  readonly #run: YtDlpCommandRunner;
  readonly #bundledCommand: string;
  readonly #python: string;
  #bundledVersion: string | null = null;

  constructor(options: {
    db: Db;
    http: HttpRequester;
    dataDir: string;
    run?: YtDlpCommandRunner;
    bundledCommand?: string;
    python?: string;
  }) {
    this.#db = options.db;
    this.#http = options.http;
    this.updatesDir = path.join(options.dataDir, "tools", "yt-dlp");
    this.#run = options.run ?? defaultCommandRunner;
    this.#bundledCommand =
      options.bundledCommand ?? process.env.MEDIARR_YTDLP_PATH ?? "yt-dlp";
    this.#python = options.python ?? process.env.MEDIARR_YTDLP_PYTHON ?? "python3";
  }

  async autoUpdateEnabled(): Promise<boolean> {
    const row = await this.#db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", YTDLP_AUTO_UPDATE_SETTING)
      .executeTakeFirst();
    // Owner choice: ON unless explicitly turned off.
    return !row || !["0", "false", "off"].includes(row.value.trim().toLowerCase());
  }

  async state(): Promise<YtDlpUpdateState> {
    const row = await this.#db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", YTDLP_UPDATE_STATE_SETTING)
      .executeTakeFirst();
    if (!row) return { ...EMPTY_STATE };
    try {
      const raw = JSON.parse(row.value) as Record<string, unknown>;
      return {
        installed: parseInstalled(raw.installed),
        previous: parseInstalled(raw.previous),
        lastCheckAt: typeof raw.lastCheckAt === "string" ? raw.lastCheckAt : null,
        lastResult: RESULTS.includes(raw.lastResult as YtDlpUpdateResult)
          ? (raw.lastResult as YtDlpUpdateResult)
          : null,
        lastError: typeof raw.lastError === "string" ? raw.lastError : null,
        latestSeen: typeof raw.latestSeen === "string" ? raw.latestSeen : null,
      };
    } catch {
      return { ...EMPTY_STATE };
    }
  }

  async #saveState(state: YtDlpUpdateState): Promise<void> {
    const value = JSON.stringify(state);
    const now = nowIso();
    await this.#db
      .insertInto("app_settings")
      .values({ key: YTDLP_UPDATE_STATE_SETTING, value, updated_at: now })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value, updated_at: now }))
      .execute();
  }

  /** The bundled binary's version (cached once it answers). */
  async bundledVersion(): Promise<string | null> {
    if (this.#bundledVersion) return this.#bundledVersion;
    try {
      const { stdout, code } = await this.#run(this.#bundledCommand, ["--version"], {
        timeoutMs: 15_000,
      });
      const version = stdout.trim();
      if (code === 0 && isYtDlpVersion(version)) this.#bundledVersion = version;
    } catch {
      // an unavailable bundled binary is reported by the extractor diagnostics
    }
    return this.#bundledVersion;
  }

  /** The versioned file of a recorded install; null for a version that is not date-shaped. */
  #fileFor(entry: InstalledYtDlp | null): string | null {
    return entry && fileSafeVersion(entry.version)
      ? path.join(this.updatesDir, versionedName(entry.version))
      : null;
  }

  #invocationFor(file: string): YtDlpCommand {
    return { command: this.#python, args: [file, ...SAFE_FLAGS] };
  }

  /**
   * sha256 of a file on disk, null when missing. Hashed on every call (the binary is a few MB), so
   * an in-place edit that restores size and mtime is still caught before the file is executed.
   */
  async #fileSha256(file: string): Promise<string | null> {
    try {
      const info = await stat(file);
      if (!info.isFile()) return null;
      return sha256(await readFile(file));
    } catch {
      return null;
    }
  }

  async #usable(entry: InstalledYtDlp | null, file: string): Promise<boolean> {
    if (!entry?.smokeTestPassed) return false;
    return (await this.#fileSha256(file)) === entry.sha256;
  }

  /**
   * The binary every yt-dlp call uses: the verified update when its recorded hash still matches
   * the file and its smoke test passed (and it is not older than the bundled one), else the
   * one-step rollback copy under the same rules, else the bundled pinned binary.
   */
  async resolve(): Promise<YtDlpResolved> {
    const state = await this.state();
    const bundled = await this.bundledVersion();
    const candidates: [YtDlpResolved["source"], InstalledYtDlp | null, string | null][] = [
      ["updated", state.installed, this.#fileFor(state.installed)],
      ["previous", state.previous, this.#fileFor(state.previous)],
    ];
    for (const [source, entry, file] of candidates) {
      if (!entry || !file || (bundled && compareYtDlpVersions(entry.version, bundled) < 0)) continue;
      if (await this.#usable(entry, file))
        return { ...this.#invocationFor(file), source, version: entry.version, path: file };
    }
    return { command: this.#bundledCommand, args: [], source: "bundled", version: bundled, path: null };
  }

  async #get(url: string, maxBytes: number, accept: string): Promise<SafeResponse> {
    let current = new URL(url);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (current.protocol !== "https:" || !DOWNLOAD_HOSTS.has(current.hostname))
        throw new Error(`refusing yt-dlp download from ${current.hostname}`);
      const res = await this.#http.request(current, {
        method: "GET",
        redirect: "manual",
        headers: { accept },
        maxResponseBytes: maxBytes,
        timeoutMs: 120_000,
      });
      if (res.statusCode >= 300 && res.statusCode < 400) {
        const location = res.headers.location;
        if (typeof location !== "string") throw new Error("redirect without a location");
        current = new URL(location, current);
        continue;
      }
      if (res.statusCode !== 200) throw new Error(`download returned HTTP ${res.statusCode}`);
      if (res.body.length > maxBytes) throw new Error("download exceeds the size limit");
      return res;
    }
    throw new Error("too many redirects");
  }

  /**
   * One update check. `manual` (Update now) runs even when automatic updates are off; the weekly
   * job passes nothing and is a no-op without any request while the setting is off.
   */
  async runUpdate(options: { manual?: boolean } = {}): Promise<{
    result: YtDlpUpdateResult;
    version: string | null;
    error?: string;
  }> {
    const state = await this.state();
    const checkedAt = nowIso();
    if (!options.manual && !(await this.autoUpdateEnabled())) {
      await this.#saveState({ ...state, lastResult: "disabled", lastError: null });
      return { result: "disabled", version: state.installed?.version ?? null };
    }
    let staged: string | null = null;
    try {
      const releaseRes = await this.#http.request(YTDLP_RELEASE_API, {
        method: "GET",
        headers: { accept: "application/vnd.github+json" },
        maxResponseBytes: MAX_RELEASE_BYTES,
        timeoutMs: 30_000,
      });
      if (releaseRes.statusCode !== 200)
        throw new Error(`GitHub release lookup returned HTTP ${releaseRes.statusCode}`);
      const release = releaseRes.json() as {
        tag_name?: unknown;
        draft?: unknown;
        prerelease?: unknown;
        assets?: { name?: unknown; size?: unknown; browser_download_url?: unknown }[];
      };
      const tag = typeof release.tag_name === "string" ? release.tag_name.trim() : "";
      if (release.draft === true || release.prerelease === true) {
        await this.#saveState({
          ...state,
          lastCheckAt: checkedAt,
          lastResult: "skipped-prerelease",
          lastError: null,
          latestSeen: tag || null,
        });
        return { result: "skipped-prerelease", version: state.installed?.version ?? null };
      }
      if (!isYtDlpVersion(tag)) throw new Error("latest release tag is not a yt-dlp version");
      const active = await this.resolve();
      const bundled = await this.bundledVersion();
      if (
        tag === active.version ||
        (active.version && compareYtDlpVersions(tag, active.version) < 0) ||
        (bundled && compareYtDlpVersions(tag, bundled) <= 0)
      ) {
        await this.#saveState({
          ...state,
          lastCheckAt: checkedAt,
          lastResult: "current",
          lastError: null,
          latestSeen: tag,
        });
        return { result: "current", version: active.version };
      }
      const assetUrl = (name: string, maxBytes: number) => {
        const asset = (release.assets ?? []).find((entry) => entry?.name === name);
        const expected = `https://github.com/yt-dlp/yt-dlp/releases/download/${tag}/${name}`;
        if (!asset || asset.browser_download_url !== expected)
          throw new Error(`release ${tag} has no ${name} asset`);
        if (typeof asset.size === "number" && asset.size > maxBytes)
          throw new Error(`${name} exceeds the size limit`);
        return expected;
      };
      const binaryUrl = assetUrl(YTDLP_ASSET_NAME, MAX_BINARY_BYTES);
      const sumsUrl = assetUrl(YTDLP_SUMS_ASSET_NAME, MAX_SUMS_BYTES);
      const sums = (await this.#get(sumsUrl, MAX_SUMS_BYTES, "text/plain")).text();
      const expected = sumsEntryFor(sums, YTDLP_ASSET_NAME);
      if (!expected) throw new Error(`SHA2-256SUMS has no entry for ${YTDLP_ASSET_NAME}`);
      const binary = (await this.#get(binaryUrl, MAX_BINARY_BYTES, "application/octet-stream")).body;
      const actual = sha256(binary);
      if (actual !== expected)
        throw new Error(`checksum mismatch for ${YTDLP_ASSET_NAME} ${tag}: refusing to install`);

      await mkdir(this.updatesDir, { recursive: true });
      staged = path.join(this.updatesDir, `.yt-dlp.${randomUUID()}.tmp`);
      const handle = await open(
        staged,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
        0o755
      );
      try {
        await handle.writeFile(binary);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await chmod(staged, 0o755);
      const stagedSha = await this.#fileSha256(staged);
      if (stagedSha !== expected)
        throw new Error("staged file does not match the verified checksum");
      const invocation = this.#invocationFor(staged);
      const smoke = await this.#run(invocation.command, [...invocation.args, "--version"], {
        timeoutMs: SMOKE_TIMEOUT_MS,
      });
      const reported = smoke.stdout.trim();
      if (smoke.code !== 0 || !isYtDlpVersion(reported) || reported !== tag)
        throw new Error(
          `smoke test failed (exit ${smoke.code ?? "killed"}): ${(reported || smoke.stderr.trim()).slice(0, 200)}`
        );

      // A new file per version: nothing a running yt-dlp holds open is replaced or rewritten.
      const target = path.join(this.updatesDir, versionedName(tag));
      const current = this.#fileFor(state.installed);
      const previous =
        state.installed && current && (await this.#usable(state.installed, current))
          ? state.installed
          : state.previous;
      await rename(staged, target);
      staged = null;
      await this.#syncDir();
      const installed: InstalledYtDlp = {
        version: tag,
        sha256: expected,
        installedAt: nowIso(),
        smokeTestPassed: true,
      };
      await this.#saveState({
        installed,
        previous,
        lastCheckAt: checkedAt,
        lastResult: "installed",
        lastError: null,
        latestSeen: tag,
      });
      await this.#prune([installed, previous]);
      return { result: "installed", version: tag };
    } catch (err) {
      const message = (err as Error).message.slice(0, 500);
      await this.#saveState({
        ...state,
        lastCheckAt: checkedAt,
        lastResult: "failed",
        lastError: message,
      });
      return { result: "failed", version: state.installed?.version ?? null, error: message };
    } finally {
      if (staged) await rm(staged, { force: true }).catch(() => undefined);
    }
  }

  /** Remove release files that are neither the current nor the rollback copy (best effort). */
  async #prune(keep: (InstalledYtDlp | null)[]): Promise<void> {
    const kept = new Set(
      keep.flatMap((entry) => (entry && fileSafeVersion(entry.version) ? [versionedName(entry.version)] : []))
    );
    const names = await readdir(this.updatesDir).catch(() => [] as string[]);
    for (const name of names) {
      const release = name.startsWith(`${YTDLP_ASSET_NAME}-`) || name === YTDLP_ASSET_NAME || name === `${YTDLP_ASSET_NAME}.previous`;
      if (release && !kept.has(name)) {
        await rm(path.join(this.updatesDir, name), { force: true }).catch(() => undefined);
      }
    }
  }

  async #syncDir(): Promise<void> {
    if (process.platform === "win32") return;
    const dir = await open(this.updatesDir, "r").catch(() => null);
    if (!dir) return;
    try {
      await dir.sync();
    } catch {
      // directory fsync is best-effort on filesystems that do not support it
    } finally {
      await dir.close();
    }
  }
}
