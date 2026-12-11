import { randomBytes } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { nowIso, type Db } from "@mediarr/database";
import type { HttpRequester } from "@mediarr/networking";

/**
 * Optional speech-to-text (master TODO 297/187). Off until the owner names a Whisper-compatible
 * service (the OpenAI `/v1/audio/transcriptions` contract, which faster-whisper-server, whisper.cpp's
 * server and LocalAI implement). One podcast episode's audio is sent there on request and the
 * returned WebVTT is stored in the database with its provenance; no file is written beside media.
 */
export const TRANSCRIPTION_SETTINGS_KEY = "transcription.settings";
const MAX_AUDIO_BYTES = 300 * 1024 * 1024;
const MAX_TRANSCRIPT_BYTES = 4 * 1024 * 1024;

export interface TranscriptionSettings {
  /** base URL of the service, e.g. http://whisper:8000 */
  endpoint: string | null;
  model: string;
}

export async function readTranscriptionSettings(db: Db): Promise<TranscriptionSettings> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", TRANSCRIPTION_SETTINGS_KEY)
    .executeTakeFirst();
  try {
    const value = JSON.parse(row?.value ?? "{}") as Partial<TranscriptionSettings>;
    return {
      endpoint: typeof value.endpoint === "string" && value.endpoint ? value.endpoint : null,
      model: typeof value.model === "string" && value.model ? value.model : "whisper-1",
    };
  } catch {
    return { endpoint: null, model: "whisper-1" };
  }
}

export async function writeTranscriptionSettings(db: Db, settings: TranscriptionSettings) {
  const at = nowIso();
  const value = JSON.stringify(settings);
  await db
    .insertInto("app_settings")
    .values({ key: TRANSCRIPTION_SETTINGS_KEY, value, updated_at: at })
    .onConflict((conflict) => conflict.column("key").doUpdateSet({ value, updated_at: at }))
    .execute();
}

function transcriptionUrl(endpoint: string): string {
  const base = new URL(endpoint);
  if (base.protocol !== "http:" && base.protocol !== "https:")
    throw new Error("the transcription service must be an http(s) URL");
  const root = base.href.replace(/\/+$/, "");
  return root.endsWith("/v1") ? `${root}/audio/transcriptions` : `${root}/v1/audio/transcriptions`;
}

/** Multipart upload of one audio file; returns the service's WebVTT. */
export async function transcribeAudio(
  http: HttpRequester,
  settings: { endpoint: string; model: string; apiKey?: string | null },
  filePath: string,
  options: { format?: "vtt" | "srt"; language?: string; signal?: AbortSignal } = {}
): Promise<string> {
  options.signal?.throwIfAborted();
  const format = options.format ?? "vtt";
  const info = await stat(filePath);
  if (!info.isFile()) throw new Error("the episode file is not a regular file");
  if (info.size > MAX_AUDIO_BYTES) throw new Error("the episode is too large to transcribe");
  const boundary = `----mediarr${randomBytes(12).toString("hex")}`;
  const field = (name: string, value: string) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const fileName = path.basename(filePath).replace(/["\r\n]/g, "_");
  const body = Buffer.concat([
    Buffer.from(
      field("model", settings.model) +
        field("response_format", format) +
        (options.language && /^[a-z]{2,3}$/.test(options.language) ? field("language", options.language) : "")
    ),
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${fileName}"\r\n` +
        "Content-Type: application/octet-stream\r\n\r\n"
    ),
    await readFile(filePath, options.signal ? { signal: options.signal } : {}),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await http.request(transcriptionUrl(settings.endpoint), {
    method: "POST",
    headers: {
      "content-type": `multipart/form-data; boundary=${boundary}`,
      ...(settings.apiKey ? { authorization: `Bearer ${settings.apiKey}` } : {}),
    },
    body,
    timeoutMs: 30 * 60 * 1000,
    maxResponseBytes: MAX_TRANSCRIPT_BYTES,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  options.signal?.throwIfAborted();
  if (res.statusCode !== 200)
    throw new Error(`transcription service answered HTTP ${res.statusCode}`);
  const text = res.text();
  if (format === "vtt" ? !/^﻿?WEBVTT/.test(text) : !/-->/.test(text))
    throw new Error(`the transcription service did not return ${format === "vtt" ? "WebVTT" : "SRT"}`);
  return text;
}

/** Transcribe one downloaded podcast episode and store the result. */
export async function transcribePodcastEpisode(deps: {
  db: Db;
  http: HttpRequester;
  episodeId: string;
  podcastRoot: string;
  apiKey?: string | null;
  signal?: AbortSignal;
}): Promise<{ status: "stored" | "skipped"; reason?: string }> {
  const settings = await readTranscriptionSettings(deps.db);
  if (!settings.endpoint)
    return { status: "skipped", reason: "no transcription service is configured" };
  const row = await deps.db
    .selectFrom("podcast_episodes as e")
    .innerJoin("file_assets as f", "f.id", "e.file_asset_id")
    .select(["f.id as fileId", "f.path"])
    .where("e.identity_id", "=", deps.episodeId)
    .where("f.missing_since", "is", null)
    .executeTakeFirst();
  if (!row) return { status: "skipped", reason: "the episode has no downloaded file" };
  // resolve symlinks on both sides: a link inside the library must not upload a file outside it
  const [root, file] = await Promise.all([
    realpath(deps.podcastRoot).catch(() => null),
    realpath(row.path).catch(() => null),
  ]);
  const relative = root && file ? path.relative(root, file) : "";
  if (!root || !file || !relative || (relative === ".." || relative.startsWith(`..${path.sep}`)) || path.isAbsolute(relative))
    return { status: "skipped", reason: "the episode file is outside the podcast library" };
  const content = await transcribeAudio(
    deps.http,
    { endpoint: settings.endpoint, model: settings.model, apiKey: deps.apiKey ?? null },
    file,
    deps.signal ? { signal: deps.signal } : {}
  );
  const resourceRef = `podcast-episode:${deps.episodeId}`;
  const values = {
    file_asset_id: row.fileId,
    format: "vtt" as const,
    content,
    service: new URL(settings.endpoint).host,
    model: settings.model,
    created_at: nowIso(),
  };
  await deps.db
    .insertInto("media_transcripts")
    .values({ resource_ref: resourceRef, ...values })
    .onConflict((conflict) => conflict.column("resource_ref").doUpdateSet(values))
    .execute();
  return { status: "stored" };
}
