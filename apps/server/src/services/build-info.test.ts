import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveBuildInfo } from "./build-info.js";

const SHA = "4378cc3b9f0000000000000000000000000000ab";

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-build-info-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe("resolveBuildInfo", () => {
  it("prefers explicit environment over the build file", () => {
    const file = path.join(tmp, "build-info.json");
    writeFileSync(
      file,
      JSON.stringify({
        revision: "a".repeat(40),
        version: "0.9.0-rc.1",
        buildTime: "2026-01-01T00:00:00Z",
      })
    );
    const info = resolveBuildInfo({
      env: {
        MEDIARR_REVISION: SHA.toUpperCase(),
        MEDIARR_VERSION: "0.9.0-rc.2",
        MEDIARR_BUILD_TIME: "2026-09-02T20:00:00Z",
      },
      buildInfoPath: file,
      gitSearchRoot: tmp,
    });
    expect(info).toEqual({
      version: "0.9.0-rc.2",
      revision: SHA,
      buildTime: "2026-09-02T20:00:00.000Z",
      source: "env",
    });
  });

  it("reads the image build file when no env override is present", () => {
    const file = path.join(tmp, "build-info.json");
    writeFileSync(
      file,
      JSON.stringify({ revision: SHA, version: "0.1.0", buildTime: "2026-09-02T19:57:00Z" })
    );
    const info = resolveBuildInfo({ env: {}, buildInfoPath: file, gitSearchRoot: tmp });
    expect(info).toEqual({
      version: "0.1.0",
      revision: SHA,
      buildTime: "2026-09-02T19:57:00.000Z",
      source: "build-file",
    });
  });

  it("rejects a malformed revision instead of reporting a guess", () => {
    const file = path.join(tmp, "build-info.json");
    writeFileSync(file, JSON.stringify({ revision: "unknown", buildTime: "2026-09-02T19:57:00Z" }));
    const info = resolveBuildInfo({
      env: { MEDIARR_REVISION: "not-a-sha" },
      buildInfoPath: file,
      gitSearchRoot: tmp,
    });
    expect(info).toEqual({ version: null, revision: "unknown", buildTime: null, source: "unknown" });
  });

  it("falls back to the image version when only revision is overridden", () => {
    const file = path.join(tmp, "build-info.json");
    writeFileSync(
      file,
      JSON.stringify({ revision: "a".repeat(40), version: "1.2.3-rc.4", buildTime: "2026-01-01T00:00:00Z" })
    );
    const info = resolveBuildInfo({
      env: { MEDIARR_REVISION: SHA },
      buildInfoPath: file,
      gitSearchRoot: tmp,
    });
    expect(info.version).toBe("1.2.3-rc.4");
    expect(info.revision).toBe(SHA);
    expect(info.source).toBe("env");
  });

  it("rejects malformed version metadata without discarding valid revision provenance", () => {
    const file = path.join(tmp, "build-info.json");
    writeFileSync(
      file,
      JSON.stringify({ revision: SHA, version: "release-latest", buildTime: "2026-09-02T19:57:00Z" })
    );
    const info = resolveBuildInfo({ env: {}, buildInfoPath: file, gitSearchRoot: tmp });
    expect(info.version).toBeNull();
    expect(info.revision).toBe(SHA);
    expect(info.source).toBe("build-file");
  });

  it("resolves a developer checkout from .git/HEAD via a symbolic ref", () => {
    const gitDir = path.join(tmp, ".git");
    mkdirSync(path.join(gitDir, "refs", "heads"), { recursive: true });
    writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(gitDir, "refs", "heads", "main"), `${SHA}\n`);
    const nested = path.join(tmp, "apps", "server");
    mkdirSync(nested, { recursive: true });
    const info = resolveBuildInfo({
      env: {},
      buildInfoPath: path.join(tmp, "missing.json"),
      gitSearchRoot: nested,
    });
    expect(info).toEqual({ version: null, revision: SHA, buildTime: null, source: "git" });
  });

  it("resolves a packed ref", () => {
    const gitDir = path.join(tmp, ".git");
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      path.join(gitDir, "packed-refs"),
      `# pack-refs with: peeled fully-peeled sorted\n${SHA} refs/heads/main\n`
    );
    const info = resolveBuildInfo({
      env: {},
      buildInfoPath: path.join(tmp, "missing.json"),
      gitSearchRoot: tmp,
    });
    expect(info.revision).toBe(SHA);
    expect(info.source).toBe("git");
  });

  it("reports unknown when nothing recorded the revision", () => {
    const info = resolveBuildInfo({
      env: {},
      buildInfoPath: path.join(tmp, "missing.json"),
      gitSearchRoot: tmp,
    });
    expect(info).toEqual({ version: null, revision: "unknown", buildTime: null, source: "unknown" });
  });
});
