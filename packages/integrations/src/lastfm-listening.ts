import type { HttpRequester } from "@mediarr/networking";
import {healthFrom,type IntegrationHealth} from "./types.js";

export type LastFmPeriod = "1month" | "3month" | "6month" | "12month";
export interface LastFmListeningSettings { apiKey: string; username: string }
export interface LastFmListeningPage {
  username: string;
  period: LastFmPeriod;
  observedAt: string;
  artists: { mbid: string | null; name: string; playCount: number; reasonCode: string | null }[];
  incomplete: boolean;
}
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const mbid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function integer(value: unknown) {
  const parsed = typeof value === "string" && /^\d{1,16}$/.test(value) ? Number(value) : value;
  return typeof parsed === "number" && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}
/** An explicitly configured public listening chart, never an auth/scrobble operation. */
export class LastFmListeningClient {
  readonly kind = "lastfm";
  constructor(private readonly http: HttpRequester, private readonly settings: LastFmListeningSettings) {}
  async test():Promise<IntegrationHealth>{
    try{await this.topArtists("1month",1);return healthFrom(true,"Configured listening chart is available");}
    catch{return healthFrom(false,"Configured listening chart or credentials are unavailable");}
  }
  async topArtists(period: LastFmPeriod, limit = 10, signal?: AbortSignal): Promise<LastFmListeningPage> {
    if (!["1month", "3month", "6month", "12month"].includes(period) || !Number.isInteger(limit) || limit < 1 || limit > 10 ||
      !/^[a-f0-9]{32}$/i.test(this.settings.apiKey) || !/^[a-z0-9_-]{1,64}$/i.test(this.settings.username)) throw new Error("Last.fm listening configuration is unavailable");
    signal?.throwIfAborted();
    const query = new URLSearchParams({method:"user.getTopArtists", user:this.settings.username, period, limit:String(limit), page:"1", api_key:this.settings.apiKey, format:"json"});
    const response = await this.http.request(`https://ws.audioscrobbler.com/2.0/?${query}`, {
      method:"GET", headers:{accept:"application/json"}, timeoutMs:15000, maxResponseBytes:262144, ...(signal ? {signal} : {})
    });
    signal?.throwIfAborted();
    const body: unknown = response.json();
    if (!record(body) || body.error !== undefined || !record(body.topartists)) throw new Error("Last.fm listening response is unavailable");
    const chart = body.topartists, attr = chart["@attr"];
    if (!record(attr) || attr.user !== this.settings.username || !Array.isArray(chart.artist) || chart.artist.length > limit) throw new Error("Last.fm listening account evidence is unavailable");
    const total = integer(attr.total), page = integer(attr.page), perPage = integer(attr.perPage);
    if (total === null || total < chart.artist.length || page !== 1 || perPage !== limit || (total > 0 && chart.artist.length === 0)) throw new Error("Last.fm listening page is incomplete");
    const seen = new Set<string>();
    const artists = chart.artist.map(value => {
      if (!record(value) || typeof value.name !== "string" || !value.name.trim() || value.name.length > 512) throw new Error("Last.fm listening artist is unavailable");
      const playCount = integer(value.playcount);
      if (playCount === null) throw new Error("Last.fm listening count is unavailable");
      const identity = typeof value.mbid === "string" && mbid.test(value.mbid) ? value.mbid.toLowerCase() : null;
      if (identity && seen.has(identity)) throw new Error("Last.fm listening identity is ambiguous");
      if (identity) seen.add(identity);
      return {mbid:identity,name:value.name,playCount,reasonCode:identity ? null : "artist-identity-unavailable"};
    });
    return {username:this.settings.username,period,observedAt:new Date().toISOString(),artists,incomplete:total > artists.length};
  }
}
