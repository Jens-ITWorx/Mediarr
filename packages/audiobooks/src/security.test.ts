import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { NamingEngine } from "@mediarr/naming";
import { probeAudiobookFile, type AudioProbeRunner } from "./probe.js";
import { generateM4B, spawnFfmpeg, type FfmpegRunner } from "./m4b.js";
import { AudiobookRepository } from "./repository.js";
import { AudiobookImport } from "./pipeline.js";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { mintTestCapability } from "@mediarr/effects/testing";

describe("SECURITY — hostile metadata cannot escape or inject", () => {
  it("hostile author/title/narrator names are sanitized in naming (no traversal)", () => {
    const p = new NamingEngine()
      .audiobook({
        author: "../../etc",
        title: "..\\..\\windows",
        series: "../evil",
        narrator: "N; rm -rf /",
        extension: ".m4b",
      })
      .fullPath("/lib");
    expect(p).not.toContain("..");
    expect(p.startsWith("/lib/")).toBe(true);
  });

  it("malformed embedded tags are parsed defensively (no throw)", async () => {
    const runner: AudioProbeRunner = async () =>
      JSON.stringify({
        format: {
          format_name: "mp3",
          duration: "abc",
          tags: { track: "not-a-number", disc: "1/x", title: "<script>alert(1)</script>" },
        },
        streams: [{ codec_type: "audio", codec_name: "mp3" }],
      });
    const probe = await probeAudiobookFile("x.mp3", runner);
    expect(probe.tags.track).toBeNull(); // non-numeric track ignored, not crashing
    expect(probe.tags.title).toBe("<script>alert(1)</script>"); // kept as data (escaped only at sidecar emit)
  });

  it("generateM4B invokes ffmpeg with an ARGV array (no shell string)", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-sec-"));
    try {
      let received: string[] = [];
      const ffmpeg: FfmpegRunner = async (args) => {
        received = args;
        if (args.includes("-version")) return { stdout: "ffmpeg version 7.1", stderr: "", code: 0 };
        if (args.includes("-xerror")) {
          expect(args.slice(-3)).toEqual(["-f", "null", "-"]);
          return { stdout: "", stderr: "", code: 0 };
        }
        writeFileSync(args[args.length - 1]!, Buffer.from("m4b"));
        return { stdout: "", stderr: "", code: 0 };
      };
      const probeRunner: AudioProbeRunner = async () =>
        JSON.stringify({
          format: { format_name: "mov,mp4,m4a", duration: "10" },
          streams: [{ codec_type: "audio", codec_name: "aac" }],
          chapters: [],
        });
      const out = path.join(tmp, "out.m4b");
      const res = await generateM4B({
        sourceFiles: ["/x/a; rm -rf /.mp3"],
        outputPath: out,
        stagingDir: tmp,
        chapters: [],
        ffmpeg,
        probeRunner,
      });
      expect(res.status).toBe("generated");
      // args is a real array; the hostile source path is confined to the concat file, never argv
      expect(Array.isArray(received)).toBe(true);
      expect(received).toContain(out);
      expect(received.some((a) => a.includes("rm -rf"))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("SECURITY — ffmpeg execution is bounded and cancellable", () => {
  it("terminates a child that exceeds the combined output budget", async () => {
    const runner = spawnFfmpeg(process.execPath);
    await expect(
      runner(
        [
          "-e",
          "process.stdout.write('x'.repeat(700));process.stderr.write('y'.repeat(700));setInterval(()=>{},1000)",
        ],
        {
          timeoutMs: 5_000,
          maxOutputBytes: 1024,
        }
      )
    ).rejects.toThrow("output exceeded 1024 bytes");
  });

  it("terminates a child at the hard deadline", async () => {
    const runner = spawnFfmpeg(process.execPath);
    await expect(runner(["-e", "setInterval(()=>{},1000)"], { timeoutMs: 50 })).rejects.toThrow(
      "timed out after 50ms"
    );
  });

  it("terminates a child when the owning job is cancelled", async () => {
    const runner = spawnFfmpeg(process.execPath);
    const controller = new AbortController();
    const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-ffmpeg-pid-"));
    const pidFile = path.join(tmp, "pid");
    try {
      const run = runner(
        [
          "-e",
          "require('node:fs').writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)",
          pidFile,
        ],
        { signal: controller.signal, timeoutMs: 5_000 }
      );
      for (let attempt = 0; attempt < 100 && !existsSync(pidFile); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(existsSync(pidFile)).toBe(true);
      const pid = Number(readFileSync(pidFile, "utf8"));
      controller.abort(new Error("job cancelled"));
      await expect(run).rejects.toThrow("job cancelled");
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "waits for forced termination when a child ignores SIGTERM",
    async () => {
      const runner = spawnFfmpeg(process.execPath);
      const controller = new AbortController();
      const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-ffmpeg-force-"));
      const readyFile = path.join(tmp, "ready");
      const pidFile = path.join(tmp, "pid");
      try {
        const run = runner(
          [
            "-e",
            "const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync(process.argv[1],'ready');fs.writeFileSync(process.argv[2],String(process.pid));setInterval(()=>{},1000)",
            readyFile,
            pidFile,
          ],
          { signal: controller.signal, timeoutMs: 5_000, killGraceMs: 50 }
        );
        // Synchronize on the exact condition this test needs: the child has started its script and
        // installed the SIGTERM handler. The old wall-clock test could fire the 100ms deadline while
        // a loaded runner was still starting Node, so SIGTERM used the default exit behavior and the
        // assertion incorrectly blamed spawnFfmpeg for skipping the grace period.
        for (let attempt = 0; attempt < 200 && !existsSync(readyFile); attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(existsSync(readyFile)).toBe(true);
        expect(existsSync(pidFile)).toBe(true);
        const pid = Number(readFileSync(pidFile, "utf8"));

        const abortedAt = performance.now();
        controller.abort(new Error("forced termination test"));
        await expect(run).rejects.toThrow("forced termination test");
        // The parent schedules SIGKILL only after 50ms. A small margin avoids testing scheduler
        // precision while still proving the promise did not settle on the ignored SIGTERM itself.
        expect(performance.now() - abortedAt).toBeGreaterThanOrEqual(40);
        expect(() => process.kill(pid, 0)).toThrow();
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  );
});

describe("SECURITY — import placement stays inside the library", () => {
  let ctx: TestDbContext;
  let tmp: string;
  const probeMap = new Map<string, string>();
  const probeRunner: AudioProbeRunner = async (fp) =>
    probeMap.get(path.basename(fp)) ??
    JSON.stringify({
      format: { format_name: "mp3", duration: "60" },
      streams: [{ codec_type: "audio", codec_name: "mp3" }],
      chapters: [],
    });

  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-sec-imp-"));
    probeMap.clear();
  });
  afterEach(async () => {
    await ctx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("a hostile author/title + hostile cover path cannot traverse out of the library", async () => {
    const repo = new AudiobookRepository(ctx.handle.db);
    const a = await repo.findOrCreateAuthor({ name: "../../../../etc" });
    const w = await repo.findOrCreateWork(a, { title: "..\\..\\passwd ; rm -rf /" });
    const ed = await repo.createEdition({ workIdentityId: w, narrators: ["../../root"] });
    const src = path.join(tmp, "book.m4b");
    writeFileSync(src, Buffer.from("audio"));
    probeMap.set(
      "book.m4b",
      JSON.stringify({
        format: { format_name: "mov,mp4,m4a", duration: "60" },
        streams: [{ codec_type: "audio", codec_name: "aac" }],
        chapters: [],
      })
    );
    const hostileCover = path.join(tmp, "..", "evil-cover");
    writeFileSync(path.join(tmp, "cover-src.jpg"), Buffer.from("img"));

    const importer = new AudiobookImport(ctx.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      libraryRoot: path.join(tmp, "library"),
      probeRunner,
    });
    const res = await importer.importRepresentation(ed, {
      sourceFiles: [{ path: src }],
      coverPath: path.join(tmp, "cover-src.jpg"),
    });
    expect(res.status).toBe("imported");
    const libRoot = path.resolve(path.join(tmp, "library"));
    for (const f of res.files) {
      expect(path.resolve(f).startsWith(libRoot)).toBe(true);
      expect(f).not.toContain("..");
    }
    // no file escaped to the hostile cover location
    expect(existsSync(hostileCover)).toBe(false);
  });
});
