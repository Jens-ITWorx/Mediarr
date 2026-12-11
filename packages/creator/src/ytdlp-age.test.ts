import { describe, expect, it } from "vitest";
import {
  isYtDlpVersion,
  resolvingRunner,
  YTDLP_STALE_AFTER_DAYS,
  ytdlpReleaseAgeDays,
  type YtDlpRunner,
} from "./ytdlp.js";

describe("yt-dlp release age", () => {
  const now = new Date(Date.UTC(2026, 9, 23));
  it("reads date-shaped versions, including build suffixes", () => {
    expect(ytdlpReleaseAgeDays("2026.10.13", now)).toBe(10);
    expect(ytdlpReleaseAgeDays("2026.08.01.234102", now)).toBe(83);
    expect((ytdlpReleaseAgeDays("2026.08.01", now) ?? 0) > YTDLP_STALE_AFTER_DAYS).toBe(true);
  });
  it("returns null for unknown or non-date versions", () => {
    expect(ytdlpReleaseAgeDays(null, now)).toBeNull();
    expect(ytdlpReleaseAgeDays("nightly", now)).toBeNull();
  });
});

describe("yt-dlp binary resolution", () => {
  it("accepts only date-shaped versions", () => {
    expect(isYtDlpVersion("2026.10.20")).toBe(true);
    expect(isYtDlpVersion("2026.10.20.1")).toBe(true);
    expect(isYtDlpVersion("nightly")).toBe(false);
    expect(isYtDlpVersion(null)).toBe(false);
  });

  it("resolves the binary before every call and prefixes its fixed arguments", async () => {
    const seen: { command: string; args: string[] }[] = [];
    let command = "yt-dlp";
    const spawnFor = (cmd: string): YtDlpRunner => async (args) => {
      seen.push({ command: cmd, args });
      return { stdout: "", stderr: "", code: 0 };
    };
    const run = resolvingRunner(async () => ({ command, args: command === "python3" ? ["/data/yt-dlp"] : [] }), spawnFor);
    await run(["--version"]);
    command = "python3";
    await run(["--version"]);
    expect(seen).toEqual([
      { command: "yt-dlp", args: ["--version"] },
      { command: "python3", args: ["/data/yt-dlp", "--version"] },
    ]);
  });
});
