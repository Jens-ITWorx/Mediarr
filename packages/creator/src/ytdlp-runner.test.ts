import { describe, expect, it } from "vitest";
import { spawnRunner } from "./ytdlp.js";

describe("extractor process lifecycle", () => {
  it("drains normal output and preserves argument boundaries", async () => {
    const result = await spawnRunner(process.execPath)([
      "-e", "process.stdout.write(process.argv[1]); process.stderr.write('detail')", "literal; value",
    ], { timeoutMs: 5000 });
    expect(result).toEqual({ code: 0, stdout: "literal; value", stderr: "detail" });
  });

  it("settles timeout even when a descendant inherited the output pipes", async () => {
    let descendant: number | null = null;
    try {
      const result = await spawnRunner(process.execPath)([
        "-e",
        "const c=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},10000)'],{stdio:'inherit'}); console.log(c.pid); setInterval(()=>{},1000)",
      ], { timeoutMs: 1000 });
      descendant = Number(result.stdout.trim()) || null;
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("timed out");
    } finally {
      // Windows has no POSIX process group; clean up our own synthetic descendant.
      if (process.platform === "win32" && descendant) {
        try { process.kill(descendant, "SIGKILL"); } catch { /* already exited */ }
      }
    }
  }, 5000);
});
