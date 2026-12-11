import {assertCapability,type EffectCapability} from "@mediarr/effects";
import { HttpRequestError, type SafeHttpClient } from "@mediarr/networking";
import { posix } from "node:path";
import { parsePlexMusicPlayCount,type MusicPlayCountRead } from "./music-play-count.js";
import {parsePlexMusicPlaylist,MusicPlaylistNotSentError,type MusicPlaylistContext,type MusicPlaylistSnapshot,type MusicPlaylistCommand} from "./music-playlists.js";
import {
  healthFrom,
  type IntegrationHealth,
  type MediaLibraryInfo,
  type MediaServerPublisher,
  type MediaServerPublishResult,
} from "./types.js";
import {
  parseJellyfinSessions,
  parsePlexSessions,
  type MediaServerLiveSession,
} from "./mediaserver-sessions.js";

export type MediaServerKind = "plex" | "jellyfin" | "emby";

export interface MediaServerMovieItem {
  id: string;
  title: string;
  year: number | null;
  /** file paths as the media server sees them */
  paths: string[];
  tmdb: string | null;
  imdb: string | null;
  /**
   * Watched state for the account the server reports it for (Plex: the token's user; Jellyfin/Emby:
   * the configured `userId`). `null` when the server gave no user data — never read as unwatched.
   */
  played: boolean | null;
  lastPlayedAt: string | null;
}

export interface MediaServerSettings {
  url: string;
  /** Plex/Emby retain their token headers; Jellyfin uses MediaBrowser Authorization. */
  token: string;
  /** Jellyfin/Emby user whose watched state is read (an API key alone carries no user data) */
  userId?: string;
}

/**
 * Capability adapter for Plex/Jellyfin/Emby (TDARR_AND_EXTERNALS): connect/test/version,
 * library enumeration, targeted refresh. Jellyfin and Emby share the MediaBrowser API
 * surface; Plex differs and is branched per capability.
 */
export class MediaServerClient implements MediaServerPublisher {
  #sections: Promise<MediaLibraryInfo[]> | undefined;

  constructor(
    private readonly http: SafeHttpClient,
    readonly kind: MediaServerKind,
    private readonly settings: MediaServerSettings
  ) {}

  #url(path: string): string {
    return this.settings.url.replace(/\/+$/, "") + path;
  }

  #headers(): Record<string, string> {
    if (this.kind === "jellyfin") {
      if (/[\u0000-\u001f\u007f]/.test(this.settings.token))
        throw new Error("Jellyfin API token contains invalid characters");
      // Jellyfin decodes quoted scheme values with UrlDecode. Percent encoding keeps
      // quotes, commas and backslashes inside the token rather than creating parameters.
      return {
        Authorization: `MediaBrowser Token="${encodeURIComponent(this.settings.token)}"`,
        accept: "application/json",
      };
    }
    return this.kind === "plex"
      ? { "X-Plex-Token": this.settings.token, accept: "application/json" }
      : { "X-Emby-Token": this.settings.token, accept: "application/json" };
  }

  /** Token owner, not /myplex/account (which describes the server owner's account). */
  async musicPlaylistContext(signal?:AbortSignal):Promise<MusicPlaylistContext>{
    const accountId=await this.musicAccount(signal);if(this.kind!=="plex"||!accountId||accountId!==this.settings.userId)throw new Error("Current playlist account is unavailable");
    const response=await this.http.request(this.#url("/identity"),{headers:this.#headers(),redirect:"manual",timeoutMs:15000,maxResponseBytes:65536,...(signal?{signal}:{})}),body:unknown=response.json();
    if(response.statusCode!==200||response.url!==new URL(this.#url("/identity")).href||!body||typeof body!=="object"||!("MediaContainer"in body)||!body.MediaContainer||typeof body.MediaContainer!=="object"||!("machineIdentifier"in body.MediaContainer)||typeof body.MediaContainer.machineIdentifier!=="string"||!/^[a-f0-9-]{16,64}$/i.test(body.MediaContainer.machineIdentifier)||(await this.musicAccount(signal))!==accountId)throw new Error("Current playlist server identity is unavailable");
    return{kind:"plex",accountId,serverId:body.MediaContainer.machineIdentifier};
  }
  async readMusicPlaylist(id:string,signal?:AbortSignal):Promise<MusicPlaylistSnapshot>{
    if(!/^[1-9]\d{0,15}$/.test(id))throw new Error("Playlist identity is unavailable");const context=await this.musicPlaylistContext(signal),get=async(path:string,paged=false)=>{
      const target=this.#url(path),response=await this.http.request(target,{headers:{...this.#headers(),...(paged?{"X-Plex-Container-Start":"0","X-Plex-Container-Size":"101"}:{})},redirect:"manual",timeoutMs:15000,maxResponseBytes:524288,...(signal?{signal}:{})});if(response.statusCode!==200||response.url!==new URL(target).href)throw new Error("Playlist response is unavailable");return response.json();};
    const metadata=await get(`/playlists/${id}`),items=await get(`/playlists/${id}/items`,true),parsed=parsePlexMusicPlaylist(metadata,items,context,id);if(!parsed||(await this.musicPlaylistContext(signal)).serverId!==context.serverId)throw new Error("Current complete playlist is unavailable");return parsed;
  }
  async writeMusicPlaylist(command:MusicPlaylistCommand,beforeDispatch:()=>Promise<EffectCapability>,signal?:AbortSignal):Promise<{id:string}>{
    const context=await this.musicPlaylistContext(signal);let path:string,method:"POST"|"PUT"|"DELETE",id:string|null=null;
    const uri=(ids:string[])=>{if(ids.length>100||new Set(ids).size!==ids.length||ids.some(value=>!/^[1-9]\d{0,15}$/.test(value)))throw new Error("Playlist tracks are unavailable");return`server://${context.serverId}/com.plexapp.plugins.library/library/metadata/${ids.join(",")}`;};
    if(command.action==="create"){
      if(!command.title||command.title.length>256||/[\u0000-\u001f\u007f]/.test(command.title))throw new Error("Playlist title is unavailable");const query=new URLSearchParams({type:"audio",smart:"0",title:command.title});if(command.itemIds.length)query.set("uri",uri(command.itemIds));path=`/playlists?${query}`;method="POST";
    }else{
      if(command.action!=="clear"&&command.action!=="append")throw new Error("Playlist command is unsupported");id=command.playlistId;if(!/^[1-9]\d{0,15}$/.test(id))throw new Error("Playlist identity is unavailable");path=`/playlists/${id}/items`;method=command.action==="clear"?"DELETE":"PUT";if(command.action==="append")path+=`?${new URLSearchParams({uri:uri(command.itemIds)})}`;
    }
    if(command.action!=="create"){if(!command.expectedSnapshot||command.expectedSnapshot.id!==command.playlistId||(await this.readMusicPlaylist(command.playlistId,signal)).revision!==command.expectedSnapshot.revision)throw new Error("Current playlist contents changed");}
    try{const capability=await beforeDispatch();assertCapability(capability,"EXTERNAL_MUTATION","music.playlist-publish");signal?.throwIfAborted();}catch{throw new MusicPlaylistNotSentError();}const target=new URL(this.#url(path)).href,response=await this.http.request(target,{method,headers:this.#headers(),redirect:"manual",timeoutMs:15000,maxResponseBytes:524288,...(signal?{signal}:{})});signal?.throwIfAborted();if(response.statusCode!==200||response.url!==target)throw new Error("Playlist mutation acknowledgement is unavailable");
    if(id)return{id};if(command.action!=="create")throw new Error("Playlist command is unsupported");const body:unknown=response.json();if(!body||typeof body!=="object"||!("MediaContainer"in body)||!body.MediaContainer||typeof body.MediaContainer!=="object"||!("Metadata"in body.MediaContainer)||!Array.isArray(body.MediaContainer.Metadata)||body.MediaContainer.Metadata.length!==1)throw new Error("Created playlist identity is unavailable");const created:unknown=body.MediaContainer.Metadata[0];if(!created||typeof created!=="object"||!("ratingKey"in created)||typeof created.ratingKey!=="string"||!/^[1-9]\d{0,15}$/.test(created.ratingKey))throw new Error("Created playlist identity is unavailable");if(!("type"in created)||created.type!=="playlist"||!("playlistType"in created)||created.playlistType!=="audio"||!("smart"in created)||created.smart!==false||!("title"in created)||created.title!==command.title||!("leafCount"in created)||created.leafCount!==command.itemIds.length)throw new Error("Created playlist acknowledgement is incomplete");return{id:created.ratingKey};
  }

  async musicAccount(signal?:AbortSignal):Promise<string|null>{
    if(this.kind!=="plex")return null;
    signal?.throwIfAborted();
    const response=await this.http.request("https://plex.tv/api/v2/user",{headers:{...this.#headers(),"X-Plex-Product":"Mediarr","X-Plex-Client-Identifier":"mediarr-music-status"},redirect:"manual",timeoutMs:15000,maxResponseBytes:65536,...(signal?{signal}:{})});
    signal?.throwIfAborted();if(response.statusCode!==200||response.url!=="https://plex.tv/api/v2/user")return null;const body:unknown=response.json();if(!body||typeof body!=="object"||Array.isArray(body)||!("id"in body))return null;
    const id=body.id;return typeof id==="number"&&Number.isSafeInteger(id)&&id>0?String(id):typeof id==="string"&&/^[1-9]\d{0,15}$/.test(id)?id:null;
  }

  /** Plexamp's server-side count for the explicitly configured token account. */
  async musicPlayCount(itemId:string,signal?:AbortSignal):Promise<MusicPlayCountRead|null>{
    if(this.kind!=="plex"||!this.settings.userId||!/^[1-9]\d{0,15}$/.test(itemId))return null;
    const accountId=await this.musicAccount(signal);if(!accountId||accountId!==this.settings.userId)return null;
    const response=await this.http.request(this.#url(`/library/metadata/${itemId}`),{headers:this.#headers(),timeoutMs:15000,maxResponseBytes:524288,...(signal?{signal}:{})});
    signal?.throwIfAborted();const item=parsePlexMusicPlayCount(itemId,response.json());if(!item)return null;
    if(await this.musicAccount(signal)!==accountId)return null;
    return{accountId,item};
  }

  /** Read the current server identity; browser links never contain authentication material. */
  async itemWebLink(itemId: string): Promise<string | null> {
    if (!/^[A-Za-z0-9-]{1,128}$/.test(itemId)) return null;
    const base = new URL(this.settings.url);
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) return null;
    const response = await this.http.request(this.#url(this.kind === "plex" ? "/identity" : "/System/Info"), { headers: this.#headers() });
    const body = response.json() as { Id?: string; MediaContainer?: { machineIdentifier?: string } };
    const serverId = this.kind === "plex" ? body.MediaContainer?.machineIdentifier : body.Id;
    if (typeof serverId !== "string" || !/^[A-Za-z0-9-]{1,128}$/.test(serverId)) return null;
    return this.kind === "plex"
      ? `https://app.plex.tv/desktop/#!/server/${encodeURIComponent(serverId)}/details?key=${encodeURIComponent(`/library/metadata/${itemId}`)}`
      : `${base.href.replace(/\/+$/, "")}/web/index.html${this.kind === "emby" ? "#!/item" : "#/details"}?id=${encodeURIComponent(itemId)}&serverId=${encodeURIComponent(serverId)}`;
  }

  async test(): Promise<IntegrationHealth> {
    try {
      if (this.kind === "plex") {
        // /identity is public on Plex: only a real authenticated library read proves access.
        await this.libraries();
        let version: string | undefined;
        try {
          const res = await this.http.request(this.#url("/identity"), { headers: this.#headers() });
          version = (res.json() as { MediaContainer?: { version?: string } }).MediaContainer
            ?.version;
        } catch {
          // Identity/version is advisory; a successful authenticated library read is authoritative.
        }
        return healthFrom(true, undefined, version);
      }
      const res = await this.http.request(this.#url("/System/Info"), { headers: this.#headers() });
      const body = res.json() as { Version?: string; ServerName?: string };
      return healthFrom(true, body.ServerName, body.Version);
    } catch (err) {
      if (err instanceof HttpRequestError && (err.statusCode === 401 || err.statusCode === 403)) {
        return healthFrom(false, "reachable but token rejected");
      }
      return healthFrom(false, err instanceof Error ? err.message : String(err));
    }
  }

  async libraries({ verifyResponse = false } = {}): Promise<MediaLibraryInfo[]> {
    const readOptions = verifyResponse
      ? { redirect: "manual" as const, timeoutMs: 12_000, maxResponseBytes: 512 * 1024 }
      : {};
    if (this.kind === "plex") {
      const res = await this.http.request(this.#url("/library/sections"), {
        headers: this.#headers(),
        ...readOptions,
      });
      const body = res.json() as {
        MediaContainer?: {
          size?: number;
          Directory?: {
            key?: string;
            title?: string;
            type?: string;
            Location?: { path?: string }[];
          }[];
        };
      };
      if (verifyResponse && (res.statusCode !== 200 || !body?.MediaContainer ||
        !(Array.isArray(body.MediaContainer.Directory) ||
          (body.MediaContainer.Directory === undefined && body.MediaContainer.size === 0))))
        throw new Error("Media server library response is unavailable");
      return (body.MediaContainer?.Directory ?? []).map((d) => ({
        id: String(d.key ?? ""),
        name: d.title ?? "",
        kind: d.type ?? null,
        paths: (d.Location ?? []).map((l) => l.path ?? "").filter(Boolean),
      }));
    }
    const res = await this.http.request(this.#url("/Library/VirtualFolders"), {
      headers: this.#headers(),
      ...readOptions,
    });
    const body = res.json() as {
      Name?: string;
      CollectionType?: string;
      Locations?: string[];
      ItemId?: string;
    }[];
    if (verifyResponse && (res.statusCode !== 200 || !Array.isArray(body)))
      throw new Error("Media server library response is unavailable");
    return (Array.isArray(body) ? body : []).map((f) => ({
      id: String(f.ItemId ?? f.Name ?? ""),
      name: f.Name ?? "",
      kind: f.CollectionType ?? null,
      paths: f.Locations ?? [],
    }));
  }

  /** FE049 — sessions playing now (read-only; Plex /status/sessions, Jellyfin/Emby /Sessions). */
  async liveSessions(): Promise<MediaServerLiveSession[]> {
    if (this.kind === "plex") {
      const res = await this.http.request(this.#url("/status/sessions"), {
        headers: this.#headers(),
      });
      return parsePlexSessions(res.json());
    }
    const res = await this.http.request(this.#url("/Sessions?ActiveWithinSeconds=960"), {
      headers: this.#headers(),
    });
    return parseJellyfinSessions(res.json());
  }

  /**
   * One page of the server's movie items with their file path and provider ids (master TODO 339,
   * read-only). Jellyfin/Emby page the whole library; Plex pages one movie section at a time, so
   * the cursor is `<section index>:<offset>`. Returns the next cursor or null at the end.
   */
  async movieItemsPage(
    cursor: string | null,
    size = 200
  ): Promise<{ items: MediaServerMovieItem[]; next: string | null }> {
    return this.itemsPage("movie", cursor, size);
  }

  /**
   * Same listing for movies or episodes (an episode item's path is its file). `userScoped` lists
   * as the configured Jellyfin/Emby user so items carry watched state; it is used only for that,
   * because a user may see fewer libraries than the API key (the drift check lists unscoped).
   */
  async itemsPage(
    kind: "movie" | "episode",
    cursor: string | null,
    size = 200,
    userScoped = false
  ): Promise<{ items: MediaServerMovieItem[]; next: string | null }> {
    if (this.kind === "plex") {
      const sectionType = kind === "movie" ? "movie" : "show";
      // listed once per client, so a scan's index-based cursor stays stable
      this.#sections ??= this.libraries();
      const sections = (await this.#sections).filter((section) => section.kind === sectionType);
      const [sectionText, offsetText] = (cursor ?? "0:0").split(":");
      const index = Number(sectionText);
      const offset = Number(offsetText);
      const section = sections[index];
      if (!section) return { items: [], next: null };
      const res = await this.http.request(
        this.#url(
          `/library/sections/${encodeURIComponent(section.id)}/all?type=${kind === "movie" ? 1 : 4}&includeGuids=1` +
            `&X-Plex-Container-Start=${offset}&X-Plex-Container-Size=${size}`
        ),
        { headers: this.#headers(), maxResponseBytes: 16 * 1024 * 1024 }
      );
      const body = res.json() as {
        MediaContainer?: {
          totalSize?: number;
          Metadata?: {
            ratingKey?: string;
            title?: string;
            year?: number;
            Guid?: { id?: string }[];
            Media?: { Part?: { file?: string }[] }[];
            viewCount?: number;
            lastViewedAt?: number;
          }[];
        };
      };
      const rows = body.MediaContainer?.Metadata ?? [];
      const items = rows.map((row) => {
        const guid = (prefix: string) =>
          (row.Guid ?? [])
            .map((g) => g.id ?? "")
            .find((id) => id.startsWith(prefix))
            ?.slice(prefix.length) ?? null;
        return {
          id: String(row.ratingKey ?? ""),
          title: row.title ?? "",
          year: typeof row.year === "number" ? row.year : null,
          paths: (row.Media ?? [])
            .flatMap((media) => media.Part ?? [])
            .map((part) => part.file ?? "")
            .filter(Boolean),
          tmdb: guid("tmdb://"),
          imdb: guid("imdb://"),
          // Plex omits viewCount for unwatched items of the token's own account
          played: typeof row.viewCount === "number" ? row.viewCount > 0 : false,
          lastPlayedAt:
            typeof row.lastViewedAt === "number" && Number.isFinite(row.lastViewedAt)
              ? new Date(row.lastViewedAt * 1000).toISOString()
              : null,
        };
      });
      // without a reported total, a full page means there may be more
      const total = Number(body.MediaContainer?.totalSize ?? (rows.length === size ? Infinity : 0));
      const next =
        rows.length > 0 && offset + rows.length < total
          ? `${index}:${offset + rows.length}`
          : index + 1 < sections.length
            ? `${index + 1}:0`
            : null;
      return { items, next };
    }
    const start = Number(cursor ?? "0");
    const userId = userScoped ? this.settings.userId?.trim() : undefined;
    const user = userId && /^[A-Za-z0-9-]{1,64}$/.test(userId) ? userId : null;
    // only a user-scoped listing carries UserData (played state); Jellyfin 10.9+ takes it as a
    // query parameter, Emby keeps the user path
    const base =
      user && this.kind === "emby" ? `/Users/${encodeURIComponent(user)}/Items` : "/Items";
    const res = await this.http.request(
      this.#url(
        `${base}?${user && this.kind === "jellyfin" ? `userId=${encodeURIComponent(user)}&` : ""}IncludeItemTypes=${kind === "movie" ? "Movie" : "Episode"}&Recursive=true&Fields=Path,ProviderIds,ProductionYear,MediaSources` +
          `&StartIndex=${start}&Limit=${size}`
      ),
      { headers: this.#headers(), maxResponseBytes: 16 * 1024 * 1024 }
    );
    const body = res.json() as {
      Items?: {
        Id?: string;
        Name?: string;
        ProductionYear?: number;
        Path?: string;
        ProviderIds?: Record<string, string>;
        /** alternate versions merged into one item list each file here */
        MediaSources?: { Path?: string }[];
        UserData?: { Played?: boolean; LastPlayedDate?: string };
      }[];
      TotalRecordCount?: number;
    };
    const rows = body.Items ?? [];
    const ids = (row: (typeof rows)[number], key: string) =>
      Object.entries(row.ProviderIds ?? {}).find(([k]) => k.toLowerCase() === key)?.[1] ?? null;
    const items = rows.map((row) => ({
      id: String(row.Id ?? ""),
      title: row.Name ?? "",
      year: typeof row.ProductionYear === "number" ? row.ProductionYear : null,
      paths: [
        ...new Set(
          [row.Path, ...(row.MediaSources ?? []).map((source) => source.Path)].filter(
            (value): value is string => typeof value === "string" && value.length > 0
          )
        ),
      ],
      tmdb: ids(row, "tmdb"),
      imdb: ids(row, "imdb"),
      played: typeof row.UserData?.Played === "boolean" ? row.UserData.Played : null,
      lastPlayedAt:
        typeof row.UserData?.LastPlayedDate === "string" &&
        Number.isFinite(Date.parse(row.UserData.LastPlayedDate))
          ? new Date(row.UserData.LastPlayedDate).toISOString()
          : null,
    }));
    const total = Number(body.TotalRecordCount ?? (rows.length === size ? Infinity : 0));
    return {
      items,
      next: rows.length > 0 && start + rows.length < total ? String(start + rows.length) : null,
    };
  }

  /**
   * Targeted refresh after an import touched `path`. Plex refreshes the section containing the
   * path (partial refresh with `?path=`); Jellyfin/Emby take the exact path via
   * /Library/Media/Updated. Missing or ambiguous Plex mappings fail closed; broad refresh is
   * available only through the explicit refreshAll command.
   */
  async refreshPath(path: string): Promise<{ refreshed: string }> {
    if (this.kind === "plex") {
      const sections = await this.libraries();
      const canonical = (value: string): string =>
        posix.normalize(value.replace(/\\/g, "/")).replace(/\/$/, "");
      const target = canonical(path);
      const matches = sections.filter((s) =>
        s.paths.some((p) => {
          const root = canonical(p);
          return target === root || target.startsWith(`${root}/`);
        })
      );
      const section = matches.length === 1 ? matches[0] : undefined;
      if (section) {
        await this.http.request(
          this.#url(
            `/library/sections/${encodeURIComponent(section.id)}/refresh?path=${encodeURIComponent(path)}`
          ),
          { headers: this.#headers() }
        );
        return { refreshed: `section ${section.name}` };
      }
      throw new Error(
        "targeted Plex refresh requires exactly one matching library path; check the media-server path mapping"
      );
    }
    await this.http.request(this.#url("/Library/Media/Updated"), {
      method: "POST",
      headers: { ...this.#headers(), "content-type": "application/json" },
      body: JSON.stringify({ Updates: [{ Path: path, UpdateType: "Created" }] }),
    });
    return { refreshed: path };
  }

  async publishPath(path: string): Promise<MediaServerPublishResult> {
    const { refreshed } = await this.refreshPath(path);
    return { published: true, target: refreshed };
  }

  /** Post-import handoff knows this is a concrete file. Plex's partial scanner expects its
   * parent directory; generic refreshPath/publishPath still accept explicit directory targets.
   */
  async publishFilePath(filePath: string): Promise<MediaServerPublishResult> {
    return this.publishPath(
      this.kind === "plex" ? posix.dirname(filePath.replace(/\\/g, "/")) : filePath
    );
  }

  async refreshAll(): Promise<void> {
    if (this.kind === "plex") {
      await this.http.request(this.#url("/library/sections/all/refresh"), {
        headers: this.#headers(),
      });
      return;
    }
    await this.http.request(this.#url("/Library/Refresh"), {
      method: "POST",
      headers: this.#headers(),
    });
  }
}
