import { apiErrorSchema } from "@mediarr/contracts";
import { z } from "zod";
import { ApiRequestError } from "./api.js";
import { captureExpiryDrafts } from "./expiry-drafts.js";

/** Explicit artifact only: mapped server paths never enter query data or a preview component. */
export async function fetchMusicPlaylistM3u(
  integrationId: string,
  previewToken: string,
  signal: AbortSignal
): Promise<Blob> {
  if (!z.uuid().safeParse(integrationId).success || !z.uuid().safeParse(previewToken).success)
    throw new Error("MUSIC_PLAYLIST_DOWNLOAD_INVALID");
  const response = await fetch(`/api/v1/integrations/${integrationId}/music-playlists/m3u`, {
    method: "POST",
    credentials: "same-origin",
    mode: "same-origin",
    redirect: "error",
    cache: "no-store",
    headers: { "content-type": "application/json", accept: "audio/x-mpegurl" },
    body: JSON.stringify({ previewToken }),
    signal,
  });
  if (response.status === 401 && typeof document !== "undefined") {
    try {
      captureExpiryDrafts();
    } catch {
      /* Same best-effort preservation as JSON reads. */
    }
  }
  const limit = response.ok ? 1048576 : 16384,
    reader = response.body?.getReader();
  if (!reader) throw new Error("MUSIC_PLAYLIST_DOWNLOAD_INVALID");
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      signal.throwIfAborted();
      const value = await reader.read();
      if (value.done) break;
      size += value.value.byteLength;
      if (size > limit) throw new Error("MUSIC_PLAYLIST_DOWNLOAD_INVALID");
      chunks.push(value.value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  signal.throwIfAborted();
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (!response.ok) {
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      throw new Error("MUSIC_PLAYLIST_DOWNLOAD_UNAVAILABLE");
    }
    const error = apiErrorSchema.safeParse(value);
    if (error.success) throw new ApiRequestError(error.data, response.status);
    throw new Error("MUSIC_PLAYLIST_DOWNLOAD_UNAVAILABLE");
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (
    response.status !== 200 ||
    response.headers.get("content-type")?.split(";")[0] !== "audio/x-mpegurl" ||
    !text.startsWith("#EXTM3U\n") ||
    text.includes("\0")
  )
    throw new Error("MUSIC_PLAYLIST_DOWNLOAD_INVALID");
  return new Blob([bytes], { type: "audio/x-mpegurl;charset=utf-8" });
}
