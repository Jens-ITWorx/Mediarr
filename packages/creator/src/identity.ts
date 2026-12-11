/**
 * Provider identity resolution. Stable PROVIDER-NATIVE ids (video/channel/playlist id) are the
 * anchors; handles, vanity URLs, titles and historical names are aliases/evidence. A creator that
 * changes handle keeps the same Mediarr identity because we key on the channel id, not the name.
 * URL shape is resolved to a type + any embedded stable id; a handle/vanity URL needs one extractor
 * call to resolve to a channel id (handled by the caller), but is never itself the canonical id.
 */

export type SourceType = "video" | "channel" | "playlist" | "channel-handle" | "unknown";

export interface ResolvedUrl {
  type: SourceType;
  videoId?: string;
  channelId?: string;
  playlistId?: string;
  handle?: string; // an alias to resolve to a channel id, NOT canonical identity
  raw: string;
}

export function resolveYouTubeUrl(input: string): ResolvedUrl {
  const raw = input.trim();
  // bare forms (not a URL): handle "@name", channel id, playlist id
  if (!/^https?:\/\//i.test(raw) && !raw.includes("/")) {
    if (/^@[\w.-]+$/.test(raw)) return { type: "channel-handle", handle: raw, raw };
    if (/^UC[\w-]{20,}$/.test(raw)) return { type: "channel", channelId: raw, raw };
    if (/^PL[\w-]{10,}$/.test(raw) || /^(UU|OL|RD|FL)[\w-]{10,}$/.test(raw))
      return { type: "playlist", playlistId: raw, raw };
    return { type: "unknown", raw };
  }
  let u: URL | null = null;
  try {
    u = new URL(raw.startsWith("http") ? raw : `https://${raw}`);
  } catch {
    return { type: "unknown", raw };
  }

  const host = u.hostname.replace(/^www\./, "").toLowerCase();
  const parts = u.pathname.split("/").filter(Boolean);
  const list = u.searchParams.get("list");
  if (u.username || u.password || !["http:", "https:"].includes(u.protocol))
    return { type: "unknown", raw };

  // youtu.be/<id>
  if (host === "youtu.be" && parts[0])
    return { type: "video", videoId: parts[0], ...(list ? { playlistId: list } : {}), raw };

  if (host === "youtube.com" || host.endsWith(".youtube.com")) {
    // /watch?v=<id> [&list=<pl>]
    const v = u.searchParams.get("v");
    if (parts[0] === "watch" && v)
      return { type: "video", videoId: v, ...(list ? { playlistId: list } : {}), raw };
    // /shorts/<id>, /clip/<id>, /live/<id>
    if ((parts[0] === "shorts" || parts[0] === "clip" || parts[0] === "live") && parts[1])
      return { type: "video", videoId: parts[1], raw };
    // /playlist?list=<pl>
    if (parts[0] === "playlist" && list) return { type: "playlist", playlistId: list, raw };
    // a plain ?list= on any path is a playlist
    if (list && !v) return { type: "playlist", playlistId: list, raw };
    // /channel/<UC...>
    if (parts[0] === "channel" && parts[1]) return { type: "channel", channelId: parts[1], raw };
    // /@handle, /c/<name>, /user/<name> — handle/vanity, resolve to channel id later
    if (parts[0]?.startsWith("@")) return { type: "channel-handle", handle: parts[0], raw };
    if ((parts[0] === "c" || parts[0] === "user") && parts[1])
      return { type: "channel-handle", handle: parts[1], raw };
  }
  return { type: "unknown", raw };
}

/** Namespace/value alias pairs for a resolved creator/media, for the identity graph (evidence). */
export function aliasesForResolved(r: ResolvedUrl): { namespace: string; value: string }[] {
  const out: { namespace: string; value: string }[] = [];
  if (r.channelId) out.push({ namespace: "youtube.channel", value: r.channelId });
  if (r.videoId) out.push({ namespace: "youtube.video", value: r.videoId });
  if (r.playlistId) out.push({ namespace: "youtube.playlist", value: r.playlistId });
  if (r.handle) out.push({ namespace: "youtube.handle", value: r.handle });
  return out;
}

/**
 * Non-YouTube sites accepted for single media through the generic yt-dlp path (master TODO
 * 305/306). Only these hosts are passed to the extractor, so a pasted URL can never make the server
 * fetch an arbitrary or internal address. The provider key is the stable site family.
 */
const GENERIC_SITES: readonly { provider: string; hosts: RegExp; kind: "video" | "audio" }[] = [
  { provider: "vimeo", hosts: /^(?:www\.|player\.)?vimeo\.com$/, kind: "video" },
  { provider: "twitch", hosts: /^(?:www\.|m\.|clips\.)?twitch\.tv$/, kind: "video" },
  { provider: "dailymotion", hosts: /^(?:www\.)?dailymotion\.com$/, kind: "video" },
  { provider: "soundcloud", hosts: /^(?:www\.|m\.)?soundcloud\.com$/, kind: "audio" },
  { provider: "bandcamp", hosts: /^(?:[a-z0-9-]+\.)?bandcamp\.com$/, kind: "audio" },
  { provider: "archive", hosts: /^(?:www\.)?archive\.org$/, kind: "video" },
];

export function resolveGenericMediaUrl(
  input: string
): { provider: string; kind: "video" | "audio"; url: string } | null {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase();
  const site = GENERIC_SITES.find((candidate) => candidate.hosts.test(host));
  if (!site || u.pathname.split("/").filter(Boolean).length === 0) return null;
  return { provider: site.provider, kind: site.kind, url: u.toString() };
}

/**
 * Collection pages (channel, user, playlist, set, album) on the generic sites that can be
 * subscribed to (master TODO 306). Single items are rejected here; they go through
 * resolveGenericMediaUrl. Internet Archive items are single items, so archive.org has no pattern.
 */
const GENERIC_COLLECTIONS: Record<string, RegExp[]> = {
  vimeo: [/^\/(?:channels|showcase|album|groups)\/[\w-]+\/?$/i, /^\/(?!\d+\/?$)[a-z][\w-]*\/?$/i],
  twitch: [/^\/[\w]+\/(?:videos|clips)\/?$/i],
  dailymotion: [/^\/playlist\/[\w]+\/?$/i, /^\/(?!video\/)[a-z][\w.-]*\/?$/i],
  soundcloud: [/^\/[\w-]+\/?$/i, /^\/[\w-]+\/(?:sets\/[\w-]+|tracks|albums)\/?$/i],
  bandcamp: [/^\/?$/, /^\/music\/?$/i, /^\/album\/[\w-]+\/?$/i],
};

/** Site pages that look like a user/channel but are not one. */
const RESERVED_SEGMENTS = new Set([
  "channels",
  "upload",
  "discover",
  "stream",
  "search",
  "settings",
  "you",
  "pages",
  "charts",
  "features",
  "watch",
  "categories",
  "directory",
  "downloads",
  "help",
  "login",
  "signup",
]);
/** Bandcamp's own front, editorial and discovery hosts are not artist or label pages. */
const BANDCAMP_RESERVED_HOSTS = /^(?:www\.|daily\.)?bandcamp\.com$/;

/** A subscribable collection URL on an allowlisted generic site, or null. */
export function resolveGenericSourceUrl(
  input: string
): { provider: string; kind: "video" | "audio"; locator: string; label: string } | null {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase();
  const site = GENERIC_SITES.find((candidate) => candidate.hosts.test(host));
  const patterns = site ? GENERIC_COLLECTIONS[site.provider] : undefined;
  if (!site || !patterns?.some((pattern) => pattern.test(u.pathname))) return null;
  if (site.provider === "bandcamp" && BANDCAMP_RESERVED_HOSTS.test(host)) return null;
  const first = u.pathname.split("/").filter(Boolean)[0]?.toLowerCase();
  if (first && RESERVED_SEGMENTS.has(first) && u.pathname.split("/").filter(Boolean).length === 1)
    return null;
  u.hash = "";
  // Twitch's archive filter narrows a channel listing; every other query is tracking noise.
  const keep = site.provider === "twitch" ? u.searchParams.get("filter") : null;
  u.search = keep && /^[a-z_]{1,32}$/.test(keep) ? `?filter=${keep}` : "";
  // One locator per collection: no trailing slash, so /channels/x and /channels/x/ dedupe.
  if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, "");
  const label = `${host}${u.pathname === "/" ? "" : u.pathname}`;
  return { provider: site.provider, kind: site.kind, locator: u.toString(), label };
}

/** Whether a listed item URL stays on the subscribed site (a listing must not redirect the extractor). */
export function isGenericItemOf(provider: string, url: string): boolean {
  // SoundCloud set listings name most tracks by their API URL rather than the permalink.
  if (provider === "soundcloud" && /^https:\/\/api-v2\.soundcloud\.com\/tracks\/\d+$/.test(url))
    return true;
  return resolveGenericMediaUrl(url)?.provider === provider;
}

export const GENERIC_SITE_NAMES = [
  "Vimeo",
  "Twitch",
  "Dailymotion",
  "SoundCloud",
  "Bandcamp",
  "Internet Archive",
];
