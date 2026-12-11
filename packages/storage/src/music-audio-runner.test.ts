import { expect, it, vi } from "vitest";

const calls = vi.hoisted(() => vi.fn(async () => ({ stdout: "{}", stderr: "" })));
vi.mock("node:child_process", () => ({
  execFile: Object.assign(() => {}, {
    [Symbol.for("nodejs.util.promisify.custom")]: calls,
  }),
}));

import { defaultMusicAudioProbeRunner, MUSIC_AUDIO_PROBE_LIMIT } from "./music-audio-inspection.js";

it("passes shell-free argv, output/time limits and the cancellation signal to the subprocess", async () => {
  const controller = new AbortController();
  const file = "C:/synthetic/artist's track; $(no-shell).flac";
  await expect(defaultMusicAudioProbeRunner(file, controller.signal)).resolves.toBe("{}");
  expect(calls).toHaveBeenCalledWith(
    "ffprobe",
    [
      "-v",
      "error",
      "-protocol_whitelist",
      "file",
      "-format_whitelist",
      "flac,mp3,mov,ogg,wav,aiff,aac,wv,ape,asf",
      "-max_streams",
      "64",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      file,
    ],
    {
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: MUSIC_AUDIO_PROBE_LIMIT,
      signal: controller.signal,
    }
  );
});
