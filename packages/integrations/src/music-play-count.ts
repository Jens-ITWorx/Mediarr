import {assertCapability,type EffectCapability} from "@mediarr/effects";
import { healthFrom, type IntegrationHealth } from "./types.js";
import type { HttpRequester } from "@mediarr/networking";
import { createHash, randomBytes } from "node:crypto";
import {parseNavidromeMusicPlaylist,musicPlaylistNativeId,MusicPlaylistNotSentError,type MusicPlaylistContext,type MusicPlaylistSnapshot,type MusicPlaylistCommand} from "./music-playlists.js";

export interface MusicPlayCountItem {
  /** Opaque hash of the provider-reported counter identity, used only for safe aggregation. */
  counterKey?: string | undefined;
  id: string;
  files: { path: string; sizeBytes: number }[];
  playCount: number | null;
  countEvidence: "reported" | "navidrome-0.64.2-zero" | "unknown";
  lastPlayedAt: string | null;
}
export interface MusicPlayCountRead {
  accountId: string;
  item: MusicPlayCountItem;
}
export interface NavidromeSettings {
  url: string;
  apiKey: string;
  userId: string;
  clientName: string;
  authMode?: "apiKey" | "password";
  password?: string;
  playerId?: string;
  pathMappings?: { mediarrPath: string; serverPath: string }[];
}
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, max = 8192): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= max &&
  !/[\u0000-\u001f\u007f-\u009f]/.test(value);
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const date = (value: unknown): string | null =>
  typeof value === "string" &&
  value.length <= 64 &&
  Number.isFinite(Date.parse(value)) &&
  Date.parse(value) > 0
    ? new Date(value).toISOString()
    : null;
export function validMusicRemoteId(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(value);
}
export function parsePlexMusicPlayCount(id: string, body: unknown): MusicPlayCountItem | null {
  if (
    !validMusicRemoteId(id) ||
    !object(body) ||
    !object(body.MediaContainer) ||
    !Array.isArray(body.MediaContainer.Metadata) ||
    body.MediaContainer.Metadata.length !== 1
  )
    return null;
  const track: unknown = body.MediaContainer.Metadata[0];
  if (
    !object(track) ||
    track.type !== "track" ||
    track.ratingKey !== id ||
    !Array.isArray(track.Media) ||
    track.Media.length !== 1
  )
    return null;
  const media: unknown = track.Media[0];
  if (!object(media) || !Array.isArray(media.Part) || media.Part.length !== 1) return null;
  const part: unknown = media.Part[0];
  if (!object(part) || !text(part.file) || !count(part.size)) return null;
  return {
    id,
    counterKey: text(track.guid,1024) ? createHash("sha256").update("plex:"+track.guid).digest("hex") : undefined,
    files: [{ path: part.file, sizeBytes: part.size }],
    playCount: count(track.viewCount) ? track.viewCount : null,
    countEvidence: count(track.viewCount) ? "reported" : "unknown",
    lastPlayedAt:
      count(track.lastViewedAt) && track.lastViewedAt > 0 && track.lastViewedAt <= 8640000000000
        ? new Date(track.lastViewedAt * 1000).toISOString()
        : null,
  };
}
export function parseNavidromeMusicPlayCount(id: string, body: unknown): MusicPlayCountItem | null {
  if (!validMusicRemoteId(id) || !object(body) || !object(body["subsonic-response"])) return null;
  const response = body["subsonic-response"];
  if (response.status !== "ok" || !object(response.song)) return null;
  const song = response.song;
  if (
    song.id !== id ||
    song.isDir !== false ||
    song.isVideo === true ||
    !text(song.path) ||
    !count(song.size)
  )
    return null;
  // Relative tag-generated paths remain untrusted. The owning source layer requires an exact
  // absolute current mapped file; neither a matching title nor MBID can replace that proof.
  // Pinned native producer: v0.64.2's full GetSong always selects the authenticated user's
  // COALESCE(annotation.play_count,0); childFromMediaFile copies it, then Go omitempty omits 0.
  // MinimalClients returns before type/path/size. Unknown versions and partial shapes get no default.
  const nativeZero =
    !Object.hasOwn(song, "playCount") &&
    response.type === "navidrome" &&
    typeof response.serverVersion === "string" &&
    /^0\.64\.2(?: \([a-f0-9]{7,40}\))?$/.test(response.serverVersion) &&
    response.version === "1.16.1" &&
    response.openSubsonic === true &&
    song.type === "music" &&
    text(song.suffix, 16) &&
    song.size > 0 &&
    (song.path.startsWith("/") || /^[a-z]:[\\/]/i.test(song.path));
  return {
    id,
    counterKey:createHash("sha256").update("navidrome:"+song.id).digest("hex"),
    files: [{ path: song.path, sizeBytes: song.size }],
    playCount: count(song.playCount) ? song.playCount : nativeZero ? 0 : null,
    countEvidence: count(song.playCount)
      ? "reported"
      : nativeZero
        ? "navidrome-0.64.2-zero"
        : "unknown",
    lastPlayedAt: date(song.played),
  };
}
/** Current OpenSubsonic read extensions only. No password login, scrobble, player edit or scan. */
export class NavidromePlayCountClient {
  readonly kind = "navidrome";
  constructor(
    private readonly http: HttpRequester,
    private readonly settings: NavidromeSettings
  ) {}
  private url(endpoint: string) {
    return this.settings.url.replace(/\/+$/, "") + `/rest/${endpoint}.view`;
  }
  private async extensions(signal?: AbortSignal) {
    signal?.throwIfAborted();
    const query = new URLSearchParams({ f: "json", v: "1.16.1", c: this.settings.clientName });
    const res = await this.http.request(this.url("getOpenSubsonicExtensions") + `?${query}`, {
      headers: { accept: "application/json" },
      timeoutMs: 15000,
      maxResponseBytes: 65536,
      ...(signal ? { signal } : {}),
    });
    const body: unknown = res.json();
    signal?.throwIfAborted();
    if (!object(body) || !object(body["subsonic-response"])) return false;
    const response = body["subsonic-response"],
      extensions = response.openSubsonicExtensions;
    const required =
      this.settings.authMode === "password" ? ["formPost"] : ["apiKeyAuthentication", "formPost"];
    return (
      response.status === "ok" &&
      Array.isArray(extensions) &&
      extensions.length <= 64 &&
      required.every((name) =>
        extensions.some(
          (value) =>
            object(value) &&
            value.name === name &&
            Array.isArray(value.versions) &&
            value.versions.includes(1)
        )
      )
    );
  }
  private async read(
    endpoint: "tokenInfo" | "getUser" | "getSong" | "getPlaylist" | "createPlaylist" | "updatePlaylist",
    id?: string,
    signal?: AbortSignal,
    fields?:URLSearchParams,
    beforeDispatch?:()=>Promise<EffectCapability>
  ): Promise<unknown> {
    signal?.throwIfAborted();
    const salt = randomBytes(16).toString("hex");
    const body = new URLSearchParams({
      f: "json",
      v: "1.16.1",
      c: this.settings.clientName,
      ...(endpoint === "getUser" ? { username: this.settings.userId } : {}),
      ...(id ? { id } : {}),
    });
    if (this.settings.authMode === "password") {
      body.set("u", this.settings.userId);
      body.set("s", salt);
      body.set(
        "t",
        createHash("md5")
          .update((this.settings.password ?? "") + salt)
          .digest("hex")
      );
    } else body.set("apiKey", this.settings.apiKey);
    if(fields)for(const[key,value]of fields)body.append(key,value);
    const cookieName = `nd-player-${Buffer.from(this.settings.userId).toString("hex")}`;
    const target = new URL(this.url(endpoint)).href;
    if(beforeDispatch){try{const capability=await beforeDispatch();assertCapability(capability,"EXTERNAL_MUTATION","music.playlist-publish");signal?.throwIfAborted();}catch{throw new MusicPlaylistNotSentError();}}signal?.throwIfAborted();
    const res = await this.http.request(target, {
      method: "POST",
      redirect: "manual",
      headers: {
        accept: "application/json",
        "content-type": "application/x-www-form-urlencoded",
        ...(this.settings.playerId ? { cookie: `${cookieName}=${this.settings.playerId}` } : {}),
      },
      body: body.toString(),
      timeoutMs: 15000,
      maxResponseBytes: 524288,
      ...(signal ? { signal } : {}),
    });
    signal?.throwIfAborted();
    if (res.statusCode !== 200 || res.url !== target) return null;
    const cookie = res.headers["set-cookie"];
    for (const header of Array.isArray(cookie) ? cookie : cookie ? [cookie] : []) {
      if (
        header.startsWith(cookieName + "=") &&
        header.split(";", 1)[0] !== `${cookieName}=${this.settings.playerId}`
      )
        return null;
    }
    return res.json();
  }
  private async account(signal?: AbortSignal): Promise<string | null> {
    const mode = this.settings.authMode === "password" ? "getUser" : "tokenInfo",
      body = await this.read(mode, undefined, signal);
    if (!object(body) || !object(body["subsonic-response"])) return null;
    const response = body["subsonic-response"],
      value = response[mode === "getUser" ? "user" : "tokenInfo"];
    return response.status === "ok" && object(value) && text(value.username, 128)
      ? value.username
      : null;
  }
  async musicPlaylistContext(signal?:AbortSignal):Promise<MusicPlaylistContext>{
    if(!this.settings.playerId||!validMusicRemoteId(this.settings.playerId)||!this.settings.clientName||!(await this.extensions(signal)))throw new Error("Configured playlist client is unavailable");const accountId=await this.account(signal);if(!accountId||accountId!==this.settings.userId)throw new Error("Current playlist account is unavailable");return{kind:"navidrome",accountId,serverId:null};
  }
  async readMusicPlaylist(id:string,signal?:AbortSignal,allowUnmarkedEmpty=false):Promise<MusicPlaylistSnapshot>{
    if(!musicPlaylistNativeId(id))throw new Error("Playlist identity is unavailable");const context=await this.musicPlaylistContext(signal),body=await this.read("getPlaylist",id,signal),parsed=parseNavidromeMusicPlaylist(body,context,id,allowUnmarkedEmpty);if(!parsed||(await this.account(signal))!==context.accountId)throw new Error("Current complete playlist is unavailable");return parsed;
  }
  async writeMusicPlaylist(command:MusicPlaylistCommand,beforeDispatch:()=>Promise<EffectCapability>,signal?:AbortSignal):Promise<{id:string}>{
    const context=await this.musicPlaylistContext(signal),fields=new URLSearchParams();let endpoint:"createPlaylist"|"updatePlaylist"="createPlaylist",id:string|undefined;
    if(command.action==="create"){
      if(command.itemIds.length!==0||!text(command.title,256))throw new Error("Create the managed playlist empty before publishing tracks");fields.set("name",command.title);
    }else{
      if(command.action!=="private"&&command.action!=="replace")throw new Error("Playlist command is unsupported");id=command.playlistId;if(!musicPlaylistNativeId(id))throw new Error("Playlist identity is unavailable");fields.set("playlistId",id);
      if(command.action==="private"){if(!text(command.marker,256))throw new Error("Playlist marker is unavailable");endpoint="updatePlaylist";fields.set("public","false");fields.set("comment",command.marker);}
      else{if(command.itemIds.length>100||new Set(command.itemIds).size!==command.itemIds.length||command.itemIds.some(value=>!musicPlaylistNativeId(value)))throw new Error("Playlist tracks are unavailable");for(const itemId of command.itemIds)fields.append("songId",itemId);}
    }
    if(command.action!=="create"){if(!command.expectedSnapshot||command.expectedSnapshot.id!==command.playlistId||(await this.readMusicPlaylist(command.playlistId,signal,command.action==="private")).revision!==command.expectedSnapshot.revision)throw new Error("Current playlist contents changed");}
    const body=await this.read(endpoint,undefined,signal,fields,beforeDispatch);if(!object(body)||!object(body["subsonic-response"])||body["subsonic-response"].status!=="ok")throw new Error("Playlist mutation acknowledgement is unavailable");
    if(command.action==="private")return{id:command.playlistId};const playlist=parseNavidromeMusicPlaylist(body,context,id,command.action==="create");if(!playlist)throw new Error("Created or replaced playlist identity is unavailable");return{id:playlist.id};
  }
  async musicPlayCount(id: string, signal?: AbortSignal): Promise<MusicPlayCountRead | null> {
    if (
      !validMusicRemoteId(id) ||
      !text(this.settings.clientName, 128) ||
      !text(this.settings.playerId, 128) ||
      !validMusicRemoteId(this.settings.playerId) ||
      (this.settings.authMode === "password" && !this.settings.password) ||
      !(await this.extensions(signal))
    )
      return null;
    const accountId = await this.account(signal);
    if (!accountId || accountId !== this.settings.userId) return null;
    const item = parseNavidromeMusicPlayCount(id, await this.read("getSong", id, signal));
    if (!item) return null;
    if ((await this.account(signal)) !== accountId) return null;
    return { accountId, item };
  }
  async test(): Promise<IntegrationHealth> {
    try {
      if (!this.settings.playerId || !validMusicRemoteId(this.settings.playerId))
        return healthFrom(
          false,
          "Configure an existing Navidrome player ID and matching client name"
        );
      if (!(await this.extensions()))
        return healthFrom(
          false,
          "The selected authentication and form-read extensions are required"
        );
      const accountId = await this.account();
      if (!accountId) return healthFrom(false, "Configured music account is unavailable");
      if (accountId !== this.settings.userId)
        return healthFrom(false, "Configure the exact authenticated music username");
      return healthFrom(
        true,
        "Configured music account verified; exact real file paths still require the existing player's Report Real Path setting"
      );
    } catch {
      return healthFrom(false, "Music server or credentials unavailable");
    }
  }
}
