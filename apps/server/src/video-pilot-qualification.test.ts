import { describe } from "vitest";
import { registerMoviePilot } from "../../../fixtures/runtime/video-pilot-movie.js";
import { registerEpisodePilot } from "../../../fixtures/runtime/video-pilot-episode.js";

// Explicit local executable dependency gate: never silently claim this lane in ordinary CI.
// MEDIARR_VIDEO_PILOT_TESTS=1; optional MEDIARR_VIDEO_FFMPEG and MEDIARR_VIDEO_FFPROBE paths.
// Scope: real generated/decoded bytes + HTTP acquisition/journal, scripted transport, no publisher.
describe.skipIf(process.env.MEDIARR_VIDEO_PILOT_TESTS !== "1")(
  "Disposable valid-video pilot",
  () => {
    describe("movie", registerMoviePilot);
    describe("episode", registerEpisodePilot);
  }
);
