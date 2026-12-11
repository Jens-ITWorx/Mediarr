import type { ApiError } from "@mediarr/contracts/core";
import { ApiRequestError } from "./api.js";
import { captureExpiryDrafts } from "./expiry-drafts.js";

export const MAX_AUDIO_PREVIEW_BYTES = 5_760_044;
export type AudioPreviewTarget = { kind: "audiobook"; editionId: string; representationId: string } | { kind: "podcast"; showId: string; episodeId: string };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
export function audioPreviewPath(target: AudioPreviewTarget): string | null {
  if (target.kind === "audiobook") return uuid.test(target.editionId) && uuid.test(target.representationId) ? `/audiobooks/${target.editionId}/representations/${target.representationId}/audio-preview` : null;
  return uuid.test(target.showId) && uuid.test(target.episodeId) ? `/podcasts/${target.showId}/episodes/${target.episodeId}/audio-preview` : null;
}
async function boundedBody(response: Response, limit: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  const reader = response.body?.getReader(); if (!reader) throw new Error("AUDIO_PREVIEW_INVALID");
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    while (true) {
      signal.throwIfAborted(); const item = await reader.read(); if (item.done) break;
      size += item.value.byteLength;
      if (size > limit) throw new Error("AUDIO_PREVIEW_INVALID");
      chunks.push(item.value);
    }
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}
/** Canonical finite PCM only: the original media/container never reaches the browser. */
export function audioPreviewDuration(bytes: Uint8Array): number | null {
  if (bytes.byteLength < 48 || bytes.byteLength > MAX_AUDIO_PREVIEW_BYTES || (bytes.byteLength - 44) % 4 !== 0) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), ascii = (at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length));
  if (ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WAVE" || ascii(12, 4) !== "fmt " || ascii(36, 4) !== "data" || view.getUint32(4, true) !== bytes.byteLength - 8 || view.getUint32(16, true) !== 16 || view.getUint16(20, true) !== 1 || view.getUint16(22, true) !== 2 || view.getUint32(24, true) !== 48000 || view.getUint32(28, true) !== 192000 || view.getUint16(32, true) !== 4 || view.getUint16(34, true) !== 16 || view.getUint32(40, true) !== bytes.byteLength - 44) return null;
  return (bytes.byteLength - 44) / 192000;
}
export async function fetchAudioPreview(target: AudioPreviewTarget, signal: AbortSignal) {
  const path = audioPreviewPath(target); if (!path) throw new Error("AUDIO_PREVIEW_INVALID");
  const response = await fetch(`/api/v1${path}`, { credentials: "same-origin", mode: "same-origin", redirect: "error", cache: "no-store", headers: { accept: "audio/wav" }, signal });
  if (!response.ok) {
    if (response.status === 401 && typeof document !== "undefined") {
      try { captureExpiryDrafts(); } catch { /* Same best-effort draft preservation as JSON API reads. */ }
    }
    const bytes = await boundedBody(response, 16 * 1024, signal);
    let error: unknown; try { error = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new Error("AUDIO_PREVIEW_UNAVAILABLE"); }
    if (error && typeof error === "object" && "code" in error && typeof error.code === "string" && "message" in error && typeof error.message === "string" && "correlationId" in error && typeof error.correlationId === "string") throw new ApiRequestError(error as ApiError, response.status);
    throw new Error("AUDIO_PREVIEW_UNAVAILABLE");
  }
  const length = Number(response.headers.get("content-length"));
  if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0] !== "audio/wav" || response.headers.get("x-mediarr-preview-encoding") !== "pcm-s16le-stereo-48000" || !Number.isSafeInteger(length) || length < 48 || length > MAX_AUDIO_PREVIEW_BYTES) { await response.body?.cancel(); throw new Error("AUDIO_PREVIEW_INVALID"); }
  const bytes = await boundedBody(response, MAX_AUDIO_PREVIEW_BYTES, signal), durationSeconds = audioPreviewDuration(bytes);
  if (bytes.byteLength !== length || durationSeconds === null || durationSeconds > 30) throw new Error("AUDIO_PREVIEW_INVALID");
  const reportedValue = response.headers.get("x-mediarr-preview-duration"), reported = Number(reportedValue);
  if (reportedValue === null || !Number.isFinite(reported) || Math.abs(reported - durationSeconds) > 1 / 48000) throw new Error("AUDIO_PREVIEW_INVALID");
  const source = response.headers.get("x-mediarr-source-duration"), sourceDurationSeconds = source === null ? null : Number(source);
  return { blob: new Blob([bytes], { type: "audio/wav" }), durationSeconds, sourceDurationSeconds: sourceDurationSeconds !== null && Number.isFinite(sourceDurationSeconds) && sourceDurationSeconds > 0 ? sourceDurationSeconds : null };
}
