import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FfprobeRunner } from "@mediarr/storage";
import { CandidateAnalyzer } from "./analyzer.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("CandidateAnalyzer metadata-only discovery", () => {
  it("keeps ffprobe/matcher evidence but does not invoke full integrity diagnostics", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "mediarr-wb-light-"));
    roots.push(root);
    const input = path.join(root, "in");
    mkdirSync(input, { recursive: true });
    const file = path.join(input, "Dune.2021.1080p.WEB-DL.mkv");
    writeFileSync(file, "fixture-video-bytes");

    const ffprobe: FfprobeRunner = async () =>
      JSON.stringify({
        format: { format_name: "matroska", duration: "9000" },
        streams: [
          { codec_type: "video", codec_name: "hevc", width: 1920, height: 1080 },
          { codec_type: "audio", codec_name: "eac3" },
        ],
      });
    let corruptionCalls = 0;
    let fingerprintCalls = 0;
    const [candidate] = await new CandidateAnalyzer({
      ffprobeRunner: ffprobe,
      corruptionRunner: async () => {
        corruptionCalls += 1;
        return { ok: false, diagnostics: ["should not run during discovery"] };
      },
      audioFingerprintRunner: async () => {
        fingerprintCalls += 1;
        return `SHA256=${"12".repeat(32)}`;
      },
      domain: "movie",
      libraryRoots: { movie: root },
      verifyIntegrity: false,
    }).analyze([file]);

    expect(candidate).toMatchObject({
      status: "matched",
      integrity: null,
      match: { domain: "movie", title: "Dune", fields: { representation: "1080p" } },
    });
    expect(candidate?.media?.video?.height).toBe(1080);
    expect(corruptionCalls).toBe(0);
    expect(fingerprintCalls).toBe(0);
  });
});
