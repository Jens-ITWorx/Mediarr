import { isPrivateAddress } from "@mediarr/networking";
import net from "node:net";

/**
 * FE049 — one session the server is playing now, normalized across Plex and Jellyfin/Emby. Only
 * facts the server reports are filled in; anything it does not report stays null.
 */
export interface MediaServerLiveSession {
  user: string | null;
  player: string | null;
  title: string | null;
  /** series or album title for an episode or track */
  grandparentTitle: string | null;
  state: "playing" | "paused" | "buffering" | null;
  decision: "direct-play" | "direct-stream" | "transcode" | null;
  /** source quality, e.g. "1080p" or "4k" */
  resolution: string | null;
  bitrateKbps: number | null;
  /** the server's own transcode reason codes (Jellyfin/Emby); Plex reports none */
  reasons: string[];
  video: { from: string | null; to: string | null; transcoded: boolean } | null;
  audio: { from: string | null; to: string | null; transcoded: boolean } | null;
  subtitlesBurnedIn: boolean;
  /** the file path as the server sees it, for privacy scoping only (never sent to the browser) */
  path: string | null;
  /**
   * FE010 — whether the player streams from inside the home network, as the server reports it
   * (Plex Session.location / Player.local; Jellyfin/Emby RemoteEndPoint classified as a private
   * address). null when the server does not say; the address itself is never kept.
   */
  location: "lan" | "wan" | null;
}

type Rec = Record<string, unknown>;
const rec = (value: unknown): Rec | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : undefined;
const list = (value: unknown): Rec[] =>
  Array.isArray(value) ? value.map(rec).filter((item): item is Rec => Boolean(item)) : [];
const text = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;
const num = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value)
    ? value
    : typeof value === "string" && /^\d+$/.test(value)
      ? Number(value)
      : null;

/** FE010 — LAN/WAN from a reported client address; null when it is not an IP address. */
export function locationFromAddress(address: string | null): "lan" | "wan" | null {
  if (!address) return null;
  // Jellyfin may report "1.2.3.4:port" or "[v6]:port"; keep the address part only
  let host = address.trim();
  const bracket = /^\[([^\]]+)\](?::\d+)?$/.exec(host);
  if (bracket) host = bracket[1]!;
  else if (/^[\d.]+:\d+$/.test(host)) host = host.slice(0, host.lastIndexOf(":"));
  if (net.isIP(host) === 0) return null;
  return isPrivateAddress(host) ? "lan" : "wan";
}

function plexLocation(item: Rec): "lan" | "wan" | null {
  const location = text(rec(item.Session)?.location);
  if (location === "lan" || location === "wan") return location;
  const local = rec(item.Player)?.local;
  if (local === true || local === "1") return "lan";
  if (local === false || local === "0") return "wan";
  return locationFromAddress(text(rec(item.Player)?.address));
}

export function parsePlexSessions(body: unknown): MediaServerLiveSession[] {
  return list(rec(rec(body)?.MediaContainer)?.Metadata).map((item) => {
    const media = list(item.Media)[0];
    const part = list(media?.Part)[0];
    const streams = list(part?.Stream);
    const transcode = rec(item.TranscodeSession);
    const player = rec(item.Player);
    const videoStream = streams.find((stream) => stream.streamType === 1);
    const audioStream = streams.find((stream) => stream.streamType === 2 && stream.selected !== false);
    const subtitleStream = streams.find((stream) => stream.streamType === 3 && stream.selected === true);
    const videoTranscoded = transcode?.videoDecision === "transcode";
    const audioTranscoded = transcode?.audioDecision === "transcode";
    let decision: MediaServerLiveSession["decision"] = null;
    if (transcode) decision = videoTranscoded || audioTranscoded ? "transcode" : "direct-stream";
    else if (part?.decision === "copy") decision = "direct-stream";
    else if (media && (part?.decision === "directplay" || part?.decision === undefined)) decision = "direct-play";
    const state = text(player?.state);
    return {
      user: text(rec(item.User)?.title),
      player: text(player?.title) ?? text(player?.product),
      title: text(item.title),
      grandparentTitle: text(item.grandparentTitle),
      state: state === "playing" || state === "paused" || state === "buffering" ? state : null,
      decision,
      resolution: text(media?.videoResolution),
      bitrateKbps: num(media?.bitrate),
      reasons: [],
      video:
        videoStream || transcode
          ? {
              from: text(videoStream?.codec) ?? text(transcode?.sourceVideoCodec),
              to: videoTranscoded ? text(transcode?.videoCodec) : null,
              transcoded: videoTranscoded,
            }
          : null,
      audio:
        audioStream || transcode
          ? {
              from: text(audioStream?.codec) ?? text(transcode?.sourceAudioCodec),
              to: audioTranscoded ? text(transcode?.audioCodec) : null,
              transcoded: audioTranscoded,
            }
          : null,
      subtitlesBurnedIn: transcode?.subtitleDecision === "burn" || subtitleStream?.decision === "burn",
      path: text(part?.file),
      location: plexLocation(item),
    };
  });
}

export function parseJellyfinSessions(body: unknown): MediaServerLiveSession[] {
  return list(body)
    .filter((session) => rec(session.NowPlayingItem))
    .map((session) => {
      const item = rec(session.NowPlayingItem)!;
      const play = rec(session.PlayState) ?? {};
      const info = rec(session.TranscodingInfo);
      const streams = list(item.MediaStreams);
      const videoStream = streams.find((stream) => stream.Type === "Video");
      const audioStream = streams.find((stream) => stream.Type === "Audio");
      const method = text(play.PlayMethod);
      const videoTranscoded = Boolean(info && info.IsVideoDirect === false);
      const audioTranscoded = Boolean(info && info.IsAudioDirect === false);
      const height = num(videoStream?.Height);
      const bitrate = num(info?.Bitrate);
      const reasons = Array.isArray(info?.TranscodeReasons)
        ? info.TranscodeReasons.filter((reason): reason is string => typeof reason === "string")
        : [];
      return {
        user: text(session.UserName),
        player: text(session.DeviceName) ?? text(session.Client),
        title: text(item.Name),
        grandparentTitle: text(item.SeriesName) ?? text(item.Album),
        state: play.IsPaused === true ? "paused" : "playing",
        decision:
          method === "DirectPlay"
            ? "direct-play"
            : method === "DirectStream"
              ? "direct-stream"
              : method === "Transcode"
                ? "transcode"
                : null,
        resolution: height === null ? null : height >= 2000 ? "4k" : `${height}p`,
        bitrateKbps: bitrate === null ? null : Math.round(bitrate / 1000),
        reasons,
        video:
          videoStream || info
            ? {
                from: text(videoStream?.Codec),
                to: videoTranscoded ? text(info?.VideoCodec) : null,
                transcoded: videoTranscoded,
              }
            : null,
        audio:
          audioStream || info
            ? {
                from: text(audioStream?.Codec),
                to: audioTranscoded ? text(info?.AudioCodec) : null,
                transcoded: audioTranscoded,
              }
            : null,
        subtitlesBurnedIn: reasons.includes("SubtitleCodecNotSupported"),
        path: text(item.Path),
        location: locationFromAddress(text(session.RemoteEndPoint)),
      } satisfies MediaServerLiveSession;
    });
}
