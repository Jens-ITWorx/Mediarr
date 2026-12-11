import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import type { Db } from "@mediarr/database";
import { probeMusicAudio, type MusicAudioProbeRunner } from "@mediarr/storage";
import { verifyMusicPath } from "./musicDeduplication.js";

/**
 * Lyrics (master TODO 343): timed `.lrc` and plain lyrics, read-only. A LyricsProvider answers for one
 * track file; the local providers read a basename-matched sidecar next to the audio file or the
 * file's embedded lyrics tag. Remote providers can implement the same contract later behind the
 * provider governor; nothing here writes files or tags.
 */
export interface LyricsLine {
  /** milliseconds from the start, null for an untimed line */
  timeMs: number | null;
  text: string;
}
export interface Lyrics {
  source: "sidecar-lrc" | "sidecar-txt" | "embedded";
  synced: boolean;
  lines: LyricsLine[];
  /** [ar:] / [ti:] / [al:] headers of an .lrc */
  tags: Record<string, string>;
}
export interface LyricsTrack {
  filePath: string;
}
export interface LyricsProvider {
  readonly name: string;
  find(track: LyricsTrack): Promise<Lyrics | null>;
}

const SIDECAR_LIMIT = 256 * 1024;
const MAX_LINES = 2000;
const TIME = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const HEADER = /^\[([a-z]{2,8}):(.*)\]$/i;
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/** Parses LRC (or plain text): timed lines are sorted, [offset:] applied, headers collected. */
export function parseLrc(text: string): {
  synced: boolean;
  lines: LyricsLine[];
  tags: Record<string, string>;
} {
  const tags: Record<string, string> = {};
  const timed: LyricsLine[] = [];
  const plain: LyricsLine[] = [];
  let offset = 0;
  for (const raw of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.replace(CONTROL, "").trim();
    TIME.lastIndex = 0;
    const stamps = [...line.matchAll(TIME)];
    if (stamps.length && line.startsWith("[")) {
      const body = line.replace(TIME, "").trim();
      for (const stamp of stamps) {
        const fraction = stamp[3] ?? "0";
        const ms =
          (Number(stamp[1]) * 60 + Number(stamp[2])) * 1000 +
          Number(fraction.padEnd(3, "0").slice(0, 3));
        timed.push({ timeMs: ms, text: body });
      }
      continue;
    }
    const header = HEADER.exec(line);
    if (header) {
      const key = header[1]!.toLowerCase();
      const value = header[2]!.trim();
      if (key === "offset" && /^[+-]?\d+$/.test(value)) offset = Number(value);
      else tags[key] = value.slice(0, 200);
      continue;
    }
    if (line || plain.length) plain.push({ timeMs: null, text: line });
  }
  if (timed.length) {
    // A positive [offset:] shows lyrics sooner (LRC convention).
    const lines = timed
      .map((entry) => ({ ...entry, timeMs: Math.max(0, entry.timeMs! - offset) }))
      .sort((a, b) => a.timeMs - b.timeMs)
      .slice(0, MAX_LINES);
    return { synced: true, lines, tags };
  }
  while (plain.length && !plain[plain.length - 1]!.text) plain.pop();
  return { synced: false, lines: plain.slice(0, MAX_LINES), tags };
}

async function readBounded(file: string): Promise<string | null> {
  const stat = await lstat(file).catch(() => null);
  if (!stat?.isFile() || stat.size > SIDECAR_LIMIT) return null;
  // O_NOFOLLOW (where supported) closes the lstat/open window for a swapped-in link.
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)).catch(
    () => null
  );
  if (!handle) return null;
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.ino !== stat.ino || opened.size > SIDECAR_LIMIT) return null;
    const buffer = Buffer.alloc(opened.size);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

/** `<basename>.lrc`, then `<basename>.txt`, in the audio file's own directory (never followed links). */
export const sidecarLyricsProvider: LyricsProvider = {
  name: "sidecar",
  async find({ filePath }) {
    const stem = path.join(path.dirname(filePath), path.parse(filePath).name);
    for (const [extension, source] of [
      [".lrc", "sidecar-lrc"],
      [".txt", "sidecar-txt"],
    ] as const) {
      const text = await readBounded(stem + extension);
      if (text === null) continue;
      const parsed = parseLrc(text);
      if (parsed.lines.length) return { source, ...parsed };
    }
    return null;
  },
};

/** ffprobe tag names that carry lyrics: LYRICS, UNSYNCEDLYRICS, lyrics-eng (ID3 USLT), ©lyr. */
const LYRICS_TAG = /^(?:lyrics(?:-[a-z]{3})?|unsyncedlyrics|unsynced lyrics|©lyr)$/i;

export function embeddedLyricsProvider(runner?: MusicAudioProbeRunner): LyricsProvider {
  return {
    name: "embedded",
    async find({ filePath }) {
      const probe = await probeMusicAudio(filePath, runner).catch(() => null);
      if (!probe) return null;
      const entry = Object.entries({ ...probe.formatTags, ...probe.streamTags }).find(
        ([key, value]) => LYRICS_TAG.test(key) && value.trim()
      );
      if (!entry) return null;
      const parsed = parseLrc(entry[1]);
      return parsed.lines.length ? { source: "embedded", ...parsed } : null;
    },
  };
}

/**
 * Lyrics for a track: the first mapped, present file inside the music root, asked of each provider in
 * order (sidecar before embedded: an explicit .lrc is the user's choice).
 */
export async function lyricsForTrack(
  db: Db,
  input: { trackId: string; musicRoot: string; providers: LyricsProvider[] }
): Promise<{ trackId: string; lyrics: Lyrics | null; reason?: string }> {
  const files = await db
    .selectFrom("track_file_mappings as m")
    .innerJoin("file_assets as f", "f.id", "m.file_asset_id")
    .select(["f.path"])
    .where("m.track_id", "=", input.trackId)
    .where("f.missing_since", "is", null)
    .orderBy("f.path")
    .limit(4)
    .execute();
  if (files.length === 0) return { trackId: input.trackId, lyrics: null, reason: "no-file" };
  let searched = false;
  for (const file of files) {
    const contained = await verifyMusicPath(input.musicRoot, file.path).then(
      () => true,
      () => false
    );
    if (!contained) continue;
    searched = true;
    for (const provider of input.providers) {
      const lyrics = await provider.find({ filePath: file.path }).catch(() => null);
      if (lyrics) return { trackId: input.trackId, lyrics };
    }
  }
  return {
    trackId: input.trackId,
    lyrics: null,
    reason: searched ? "not-found" : "outside-library",
  };
}
