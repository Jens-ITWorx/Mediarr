import { afterEach, expect, it, vi } from "vitest";
import { audioPreviewDuration, audioPreviewPath, fetchAudioPreview } from "./audio-preview.js";
afterEach(() => vi.unstubAllGlobals());
const target = { kind: "audiobook" as const, editionId: "11111111-2222-4333-8444-555555555555", representationId: "66666666-7777-4888-9999-aaaaaaaaaaaa" };
function wav() {
  const bytes = new Uint8Array(48), view = new DataView(bytes.buffer), text = (at: number, value: string) => [...value].forEach((ch, i) => bytes[at + i] = ch.charCodeAt(0));
  text(0, "RIFF"); view.setUint32(4, 40, true); text(8, "WAVE"); text(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 2, true); view.setUint32(24, 48000, true); view.setUint32(28, 192000, true); view.setUint16(32, 4, true); view.setUint16(34, 16, true); text(36, "data"); view.setUint32(40, 4, true); return bytes;
}
it("accepts only finite canonical bounded PCM and exact internal resource identities", () => {
  expect(audioPreviewDuration(wav())).toBe(1 / 48000);
  const infinite = wav(); new DataView(infinite.buffer).setUint32(4, 0xffffffff, true); expect(audioPreviewDuration(infinite)).toBeNull();
  const compressed = wav(); new DataView(compressed.buffer).setUint16(20, 3, true); expect(audioPreviewDuration(compressed)).toBeNull();
  expect(audioPreviewPath({ ...target, representationId: "../other" })).toBeNull();
  expect(audioPreviewPath(target)).toContain(`/representations/${target.representationId}/audio-preview`);
});
it("fetches once without ranges, validates actual samples and preserves actionable API errors", async () => {
  const bytes = wav(), headers = { "content-type": "audio/wav", "content-length": "48", "x-mediarr-preview-encoding": "pcm-s16le-stereo-48000", "x-mediarr-preview-duration": String(1 / 48000) };
  const request = vi.fn().mockResolvedValueOnce(new Response(bytes, { headers })).mockResolvedValueOnce(new Response(bytes, { headers: { ...headers, "content-length": "100" } })).mockResolvedValueOnce(new Response(JSON.stringify({ code: "CONFLICT", message: "The source changed; refresh its facts.", correlationId: "fixture" }), { status: 409 }));
  vi.stubGlobal("fetch", request);
  const result = await fetchAudioPreview(target, new AbortController().signal);
  expect(result.durationSeconds).toBe(1 / 48000); expect(result.blob.size).toBe(48); expect(result.sourceDurationSeconds).toBeNull();
  expect(request.mock.calls[0]?.[1]).toMatchObject({ credentials: "same-origin", redirect: "error", cache: "no-store", headers: { accept: "audio/wav" } });
  await expect(fetchAudioPreview(target, new AbortController().signal)).rejects.toThrow("AUDIO_PREVIEW_INVALID");
  await expect(fetchAudioPreview(target, new AbortController().signal)).rejects.toThrow("The source changed");
  expect(request).toHaveBeenCalledTimes(3);
});
