import { expect, it } from "vitest";
import { verifiedSingleAudioFromProbe } from "./mediatruth.js";

it.each([
  ["flac", "flac"], ["mp3", "mp3"], ["aac", "aac"],
  ["ogg", "opus"], ["ogg", "vorbis"], ["mov,mp4,m4a,3gp,3g2,mj2", "aac"],
  ["mov,mp4,m4a,3gp,3g2,mj2", "alac"],
])("identifies a single positively probed %s/%s audio stream", (container, codec) => {
  expect(verifiedSingleAudioFromProbe({
    format: { format_name: container }, streams: [{ codec_type: "audio", codec_name: codec }],
  })).toEqual({ container, codec });
});

it.each([
  null, {}, { format: { format_name: "mp3" }, streams: [] },
  { format: { format_name: "mp3" }, streams: [{ codec_type: "audio", codec_name: "unknown" }] },
  { format: { format_name: "unknown" }, streams: [{ codec_type: "audio", codec_name: "mp3" }] },
  { format: { format_name: "mp3" }, streams: [{ codec_type: "video", codec_name: "mjpeg" }] },
  { format: { format_name: "mp3" }, streams: [{ codec_type: "audio", codec_name: "mp3" }, { codec_type: "video", codec_name: "mjpeg" }] },
  { format: { format_name: "ogg" }, streams: [{ codec_type: "audio", codec_name: "opus" }, { codec_type: "audio", codec_name: "opus" }] },
  { format: { format_name: "mp3" }, streams: [null] },
  { format: { format_name: "mp3" }, streams: [{ codec_type: "audio", codec_name: 123 }] },
  { format: { format_name: "mp3" }, streams: [{ codec_type: "audio", codec_name: "../../host" }] },
])("keeps unknown, malformed and mixed-stream probes out of audio repair authority (%j)", (probe) => {
  expect(verifiedSingleAudioFromProbe(probe)).toBeNull();
});
