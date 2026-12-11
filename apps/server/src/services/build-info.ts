import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Deployment identity (P0A). Answers "which commit is actually running?" without trusting the
 * deploy pipeline's word for it. Resolution order is deliberate — each source is more authoritative
 * than the next and the first *complete* answer wins:
 *
 * 1. `MEDIARR_REVISION` / `MEDIARR_BUILD_TIME` environment variables (explicit operator override,
 *    also what compose passes as build args);
 * 2. the `build-info.json` the Dockerfile writes into the image at build time
 *    (`MEDIARR_BUILD_INFO` or `<server root>/build-info.json`) — immutable per image, so the live
 *    container can be compared byte-for-byte with `origin/master`;
 * 3. the local git checkout (`.git/HEAD`) for developer runs — never spawns `git`;
 * 4. `unknown`, which the System page renders as a visible provenance gap rather than hiding it.
 *
 * Nothing here is secret: a commit SHA and build timestamp are exactly what an operator needs to
 * verify a deployment, and the endpoint that exposes them stays behind authentication.
 */
export interface BuildInfo {
  /** SemVer release/build identity recorded in the image, or null for an unversioned dev checkout. */
  version: string | null;
  /** full 40-hex git commit SHA, or "unknown" */
  revision: string;
  /** ISO-8601 UTC instant the image/bundle was built, or null when not recorded */
  buildTime: string | null;
  /** where the answer came from — surfaced so an "unknown" is diagnosable */
  source: "env" | "build-file" | "git" | "unknown";
}

const SHA_RE = /^[0-9a-f]{40}$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export interface ResolveBuildInfoOptions {
  env?: NodeJS.ProcessEnv;
  /** explicit build-info.json path (defaults to MEDIARR_BUILD_INFO, then <cwd>/build-info.json) */
  buildInfoPath?: string;
  /** directory to start the `.git` search from for developer runs (defaults to cwd) */
  gitSearchRoot?: string;
}

export function resolveBuildInfo(options: ResolveBuildInfoOptions = {}): BuildInfo {
  const env = options.env ?? process.env;

  const filePath =
    options.buildInfoPath ?? env.MEDIARR_BUILD_INFO ?? path.join(process.cwd(), "build-info.json");
  const fromFile = readBuildFile(filePath);
  const version = normalizeVersion(env.MEDIARR_VERSION) ?? fromFile?.version ?? null;

  const envRevision = normalizeSha(env.MEDIARR_REVISION);
  if (envRevision) {
    return {
      version,
      revision: envRevision,
      buildTime: normalizeTime(env.MEDIARR_BUILD_TIME) ?? fromFile?.buildTime ?? null,
      source: "env",
    };
  }

  if (fromFile) return { ...fromFile, version };

  const fromGit = readGitHead(options.gitSearchRoot ?? process.cwd());
  if (fromGit) return { version, revision: fromGit, buildTime: null, source: "git" };

  return { version, revision: "unknown", buildTime: null, source: "unknown" };
}

function readBuildFile(filePath: string): BuildInfo | null {
  try {
    if (!existsSync(filePath) || !statSync(filePath).isFile()) return null;
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const rec = parsed as Record<string, unknown>;
    const revision = normalizeSha(typeof rec.revision === "string" ? rec.revision : undefined);
    if (!revision) return null;
    return {
      version: normalizeVersion(typeof rec.version === "string" ? rec.version : undefined),
      revision,
      buildTime: normalizeTime(typeof rec.buildTime === "string" ? rec.buildTime : undefined),
      source: "build-file",
    };
  } catch {
    return null;
  }
}

/** Walks up from `start` looking for a `.git` directory (or worktree file) and resolves HEAD. */
function readGitHead(start: string): string | null {
  let dir = path.resolve(start);
  for (let i = 0; i < 8; i++) {
    const gitPath = path.join(dir, ".git");
    try {
      if (existsSync(gitPath)) {
        const gitDir = statSync(gitPath).isDirectory() ? gitPath : resolveGitFile(gitPath);
        if (gitDir) {
          const sha = resolveHead(gitDir);
          if (sha) return sha;
        }
      }
    } catch {
      /* unreadable checkout — fall through to the parent */
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function resolveGitFile(gitFile: string): string | null {
  const text = readFileSync(gitFile, "utf8").trim();
  const m = /^gitdir:\s*(.+)$/.exec(text);
  if (!m) return null;
  return path.resolve(path.dirname(gitFile), m[1]!.trim());
}

function resolveHead(gitDir: string): string | null {
  const head = readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
  const direct = normalizeSha(head);
  if (direct) return direct;
  const ref = /^ref:\s*(.+)$/.exec(head)?.[1]?.trim();
  if (!ref) return null;
  // worktrees keep refs in the common dir
  const candidates = [path.join(gitDir, ref)];
  const common = path.join(gitDir, "commondir");
  if (existsSync(common))
    candidates.push(path.join(path.resolve(gitDir, readFileSync(common, "utf8").trim()), ref));
  for (const c of candidates) {
    if (existsSync(c)) {
      const sha = normalizeSha(readFileSync(c, "utf8").trim());
      if (sha) return sha;
    }
  }
  // packed refs
  for (const base of [
    gitDir,
    ...(existsSync(common) ? [path.resolve(gitDir, readFileSync(common, "utf8").trim())] : []),
  ]) {
    const packed = path.join(base, "packed-refs");
    if (!existsSync(packed)) continue;
    for (const line of readFileSync(packed, "utf8").split("\n")) {
      const [sha, name] = line.trim().split(/\s+/);
      if (name === ref) return normalizeSha(sha);
    }
  }
  return null;
}

function normalizeSha(value: string | undefined): string | null {
  if (!value) return null;
  const v = value.trim().toLowerCase();
  return SHA_RE.test(v) ? v : null;
}

function normalizeTime(value: string | undefined): string | null {
  if (!value) return null;
  const t = Date.parse(value.trim());
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function normalizeVersion(value: string | undefined): string | null {
  if (!value) return null;
  const v = value.trim();
  return SEMVER_RE.test(v) ? v : null;
}
