import {expect,it,vi} from "vitest";
import type {HttpRequester,SafeResponse} from "@mediarr/networking";
import {LastFmListeningClient} from "./lastfm-listening.js";
const identity="11111111-1111-4111-8111-111111111111";
function fixture(value:unknown){const request=vi.fn<HttpRequester["request"]>(async url=>({statusCode:200,headers:{},url:String(url),body:Buffer.from(JSON.stringify(value)),json:()=>value,text:()=>JSON.stringify(value)}) satisfies SafeResponse);return{request,client:new LastFmListeningClient({request},{apiKey:"a".repeat(32),username:"listener"})};}
const page=(artists:unknown[]=[{name:"Exact artist",mbid:identity,playcount:"41"}],user="listener")=>({topartists:{artist:artists,"@attr":{user,page:"1",perPage:"10",total:String(artists.length)}}});
it("reads only the configured public chart and preserves unavailable MBIDs without a name fallback",async()=>{
 const f=fixture(page([{name:"Exact artist",mbid:identity,playcount:"41"},{name:"Same-looking artist",mbid:"",playcount:"12"}]));const controller=new AbortController(),result=await f.client.topArtists("3month",10,controller.signal);expect(result).toMatchObject({username:"listener",period:"3month",incomplete:false,artists:[{mbid:identity,playCount:41},{mbid:null,reasonCode:"artist-identity-unavailable"}]});const[url,options]=f.request.mock.calls[0]!;expect(new URL(String(url)).searchParams.get("method")).toBe("user.getTopArtists");expect(options?.signal).toBe(controller.signal);expect(options?.method).toBe("GET");expect(new URL(String(url)).search).not.toMatch(/scrobble|auth\.|password|session/);
});
it("rejects wrong account, duplicate native identity, malformed counts, provider errors and aborted reads",async()=>{
 for(const body of [page(undefined,"other-user"),page([{name:"a",mbid:identity,playcount:"1"},{name:"b",mbid:identity,playcount:"2"}]),page([{name:"a",mbid:identity,playcount:"-1"}]),{error:29,message:"Private provider detail"}])await expect(fixture(body).client.topArtists("3month")).rejects.toThrow(/Last.fm/);
 const f=fixture(page()),controller=new AbortController();controller.abort();await expect(f.client.topArtists("1month",10,controller.signal)).rejects.toThrow();expect(f.request).not.toHaveBeenCalled();
});

it("tests exactly one configured chart with redacted health outcomes",async()=>{
 const value={topartists:{artist:[],"@attr":{user:"listener",page:"1",perPage:"1",total:"0"}}},f=fixture(value);expect(await f.client.test()).toMatchObject({ok:true});expect(f.request).toHaveBeenCalledTimes(1);expect(new URL(String(f.request.mock.calls[0]![0])).searchParams.get("limit")).toBe("1");const bad=fixture({error:10,message:"api-key-secret listener"});expect(await bad.client.test()).toMatchObject({ok:false});expect(JSON.stringify(await bad.client.test())).not.toMatch(/api-key-secret|listener/);
});
