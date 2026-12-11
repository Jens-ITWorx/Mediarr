import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { classifyPayload, detectByMagic, scanPayload } from "./payload-guard.js";

/**
 * Pre-import suspicious-payload detection (§30). This is a policy layer, NOT antivirus: it asks
 * "is this the kind of thing we expected to import?", and the sharpest signal is a file whose bytes
 * contradict its name.
 */

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-payload-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function write(name: string, bytes: Buffer | string): string {
  const p = path.join(tmp, name);
  writeFileSync(p, bytes);
  return p;
}

const MKV = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const PE = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const ELF = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const LNK = Buffer.from([0x4c, 0x00, 0x00, 0x00, 0x01, 0x14, 0x02, 0x00, 0, 0, 0, 0, 0, 0, 0, 0]);

describe("expected media and sidecars are accepted", () => {
  it("accepts a real matroska file", async () => {
    const v = await classifyPayload(write("Movie.mkv", MKV));
    expect(v.classification).toBe("EXPECTED_MEDIA");
    expect(v.detectedType).toBe("matroska");
  });

  it("accepts subtitles and artwork as sidecars", async () => {
    expect((await classifyPayload(write("Movie.srt", "1\n00:00\n"))).classification).toBe(
      "ALLOWED_SIDECAR"
    );
    expect((await classifyPayload(write("poster.jpg", Buffer.from([0xff, 0xd8, 0xff, 0xe0])))).classification).toBe(
      "ALLOWED_SIDECAR"
    );
  });

  it("accepts media whose bytes are simply unrecognised rather than contradictory", async () => {
    const v = await classifyPayload(write("Odd.mp4", Buffer.alloc(16)));
    expect(v.classification).toBe("EXPECTED_MEDIA");
  });
});

describe("executables are denied however they are dressed", () => {
  it("denies a PE executable by its bytes", async () => {
    const v = await classifyPayload(write("setup.exe", PE));
    expect(v.classification).toBe("DENIED");
  });

  it("denies an ELF binary with no extension at all", async () => {
    const v = await classifyPayload(write("installer", ELF));
    expect(v.classification).toBe("DENIED");
    expect(v.detectedType).toBe("elf-executable");
  });

  it("DENIES an executable disguised with a media extension (the key case)", async () => {
    const v = await classifyPayload(write("Movie.2024.1080p.mkv", PE));
    expect(v.classification).toBe("DENIED");
    expect(v.reason).toMatch(/disguised executable/);
    expect(v.evidence).toContain("extension/content mismatch");
  });

  it("denies a script by its shebang even when named like a subtitle", async () => {
    const v = await classifyPayload(write("subs.srt", "#!/bin/sh\nrm -rf /\n"));
    expect(v.classification).toBe("DENIED");
  });

  it("denies a windows shortcut", async () => {
    expect((await classifyPayload(write("watch-me.lnk", LNK))).classification).toBe("DENIED");
  });

  it("denies script extensions even with unrecognised bytes", async () => {
    for (const name of ["run.bat", "go.ps1", "x.vbs", "y.sh", "z.js"]) {
      expect((await classifyPayload(write(name, "anything"))).classification).toBe("DENIED");
    }
  });

  it("denies a double extension hiding an executable", async () => {
    const v = await classifyPayload(write("Movie.2024.exe.mkv", Buffer.alloc(16)));
    expect(v.classification).toBe("DENIED");
    expect(v.reason).toMatch(/double extension/);
  });
});

describe("suspicious but not conclusive", () => {
  it("flags declared media whose content is a different known type", async () => {
    const v = await classifyPayload(write("Movie.mkv", Buffer.from("%PDF-1.7 fake")));
    expect(v.classification).toBe("SUSPICIOUS");
    expect(v.reason).toMatch(/does not match its content/);
  });

  it("flags an archive still present after unpack", async () => {
    const v = await classifyPayload(write("leftover.rar", Buffer.from("Rar!\x1a\x07\x00")));
    expect(v.classification).toBe("SUSPICIOUS");
  });

  it("treats unknown files as inert by default but suspicious under strict policy", async () => {
    const p = write("readme.weird", "hello");
    expect((await classifyPayload(p)).classification).toBe("ALLOWED_SIDECAR");
    expect((await classifyPayload(p, { strictUnknown: true })).classification).toBe("SUSPICIOUS");
  });

  it("honours deployer-configured extra sidecar extensions", async () => {
    const p = write("meta.custom", "x");
    const v = await classifyPayload(p, { strictUnknown: true, extraSidecarExtensions: [".custom"] });
    expect(v.classification).toBe("ALLOWED_SIDECAR");
  });
});

describe("whole-payload scanning fails closed", () => {
  it("one denied file fails the WHOLE payload — no cherry-picking the good files", async () => {
    const result = await scanPayload([
      write("Movie.mkv", MKV),
      write("Movie.srt", "subs"),
      write("bonus.exe", PE),
    ]);
    expect(result.failClosed).toBe(true);
    expect(result.denied).toHaveLength(1);
    // the legitimate media was still classified correctly — the payload fails, not the analysis
    expect(result.verdicts.filter((v) => v.classification === "EXPECTED_MEDIA")).toHaveLength(1);
  });

  it("a clean payload does not fail closed", async () => {
    const result = await scanPayload([write("Movie.mkv", MKV), write("Movie.srt", "subs")]);
    expect(result.failClosed).toBe(false);
    expect(result.denied).toEqual([]);
  });

  it("reports suspicious files without failing the payload closed", async () => {
    const result = await scanPayload([write("Movie.mkv", MKV), write("left.zip", Buffer.from("PK\x03\x04"))]);
    expect(result.failClosed).toBe(false);
    expect(result.suspicious).toHaveLength(1);
  });
});

describe("magic detection", () => {
  it("recognises the formats it claims and returns null rather than guessing", () => {
    expect(detectByMagic(MKV)).toBe("matroska");
    expect(detectByMagic(PE)).toBe("pe-executable");
    expect(detectByMagic(Buffer.from("fLaC0000"))).toBe("flac");
    expect(detectByMagic(Buffer.from([0x00, 0x01, 0x02, 0x03]))).toBeNull();
  });
});
