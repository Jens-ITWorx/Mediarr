import { createHash } from "node:crypto";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import { expect, it, vi } from "vitest";
import { SafeHttpClient, type HttpRequester, type SafeResponse } from "@mediarr/networking";
import {
  NavidromePlayCountClient,
  parseNavidromeMusicPlayCount,
  parsePlexMusicPlayCount,
} from "./music-play-count.js";
import { MediaServerClient } from "./mediaservers.js";
const song = {
  id: "song-1",
  type: "music",
  isDir: false,
  path: "/music/track.flac",
  size: 1000,
  suffix: "flac",
};
const native = (value: unknown = song, version = "0.64.2") => ({
  "subsonic-response": {
    status: "ok",
    version: "1.16.1",
    openSubsonic: true,
    type: "navidrome",
    serverVersion: version,
    song: value,
  },
});
const plex = (extra: Record<string, unknown> = {}) => ({
  MediaContainer: {
    Metadata: [
      {
        ratingKey: "42",
        type: "track",
        Media: [{ Part: [{ file: "/music/track.flac", size: 1000 }] }],
        ...extra,
      },
    ],
  },
});
function response(value: unknown, url: string): SafeResponse {
  return {
    statusCode: 200,
    headers: {},
    body: Buffer.from(JSON.stringify(value)),
    url,
    json: () => value,
    text: () => JSON.stringify(value),
  };
}
it("accepts only the token user's explicit Plex count, never global or absent counts, and rejects alternate-file track ambiguity", () => {
  expect(parsePlexMusicPlayCount("42", plex({ viewCount: 0 }))).toMatchObject({
    playCount: 0,
    countEvidence: "reported",
  });
  expect(parsePlexMusicPlayCount("42", plex({ viewCount: 12 }))).toMatchObject({ playCount: 12 });
  expect(parsePlexMusicPlayCount("42", plex({ globalViewCount: 100 }))).toMatchObject({
    playCount: null,
    countEvidence: "unknown",
  });
  expect(parsePlexMusicPlayCount("43", plex({ viewCount: 12 }))).toBeNull();
  expect(
    parsePlexMusicPlayCount(
      "42",
      plex({
        Media: [
          {
            Part: [
              { file: "a", size: 1000 },
              { file: "b", size: 1000 },
            ],
          },
        ],
        viewCount: 1,
      })
    )
  ).toBeNull();
});
it("recognizes only the pinned full native Navidrome producer's concrete omitted-zero contract; unknown and partial shapes stay unknown", () => {
  // v0.64.2: MediaFile.Get→selectMediaFile→withAnnotation user-scoped COALESCE→childFromMediaFile
  // →responses.Child.PlayCount int64 json:omitempty. MinimalClients exits before type/path/size.
  // https://github.com/navidrome/navidrome/blob/v0.64.2/persistence/sql_annotations.go#L62
  // https://github.com/navidrome/navidrome/blob/v0.64.2/server/subsonic/helpers.go#L202
  expect(parseNavidromeMusicPlayCount("song-1", native())).toMatchObject({
    playCount: 0,
    countEvidence: "navidrome-0.64.2-zero",
  });
  expect(parseNavidromeMusicPlayCount("song-1", native({ ...song, playCount: 9 }))).toMatchObject({
    playCount: 9,
    countEvidence: "reported",
  });
  for (const value of [
    native(song, "0.64.3"),
    native({ ...song, type: undefined }),
    native({ ...song, path: "Artist/Album/01-track.flac" }),
    native({ ...song, playCount: null }),
    native({ ...song, playCount: "0" }),
    native({ ...song, playCount: -1 }),
    { "subsonic-response": { ...native()["subsonic-response"], type: "other" } },
  ])
    expect(parseNavidromeMusicPlayCount("song-1", value)?.playCount).toBeNull();
  expect(
    parseNavidromeMusicPlayCount(
      "song-1",
      native({ id: "song-1", title: "Minimal response", isDir: false })
    )
  ).toBeNull();
  expect(parseNavidromeMusicPlayCount("different-id", native())).toBeNull();
});
it("uses advertised stateless form reads, keeps secrets off URLs, verifies current account and reuses the configured existing player", async () => {
  const request = vi.fn<HttpRequester["request"]>(async (url) => {
    const value = String(url).includes("getOpenSubsonicExtensions")
      ? {
          "subsonic-response": {
            status: "ok",
            openSubsonicExtensions: [{ name: "formPost", versions: [1] }],
          },
        }
      : String(url).includes("getUser")
        ? { "subsonic-response": { status: "ok", user: { username: "listener" } } }
        : native();
    return response(value, String(url));
  });
  const settings = {
    url: "https://music.example",
    apiKey: "",
    authMode: "password" as const,
    password: "private-password",
    userId: "listener",
    clientName: "Existing player",
    playerId: "existing-player",
  };
  expect(
    (await new NavidromePlayCountClient({ request }, settings).musicPlayCount("song-1"))?.item
      .playCount
  ).toBe(0);
  expect(request).toHaveBeenCalledTimes(4);
  for (const [url, options] of request.mock.calls) {
    expect(String(url)).not.toMatch(/private-password|apiKey=|scrobble|login|stream|setRating/);
    if (String(url).includes("getOpenSubsonicExtensions")) {
      expect(options?.method ?? "GET").toBe("GET");
      continue;
    }
    expect(options?.method).toBe("POST");
    expect(options?.redirect).toBe("manual");
    const body = new URLSearchParams(String(options?.body));
    expect(body.get("p")).toBeNull();
    expect(body.get("u")).toBe("listener");
    expect(body.get("t")).toBe(
      createHash("md5")
        .update("private-password" + body.get("s"))
        .digest("hex")
    );
    expect(options?.headers?.cookie).toBe(
      `nd-player-${Buffer.from("listener").toString("hex")}=existing-player`
    );
  }
  request.mockClear();
  expect(
    await new NavidromePlayCountClient(
      { request },
      { ...settings, userId: "wrong-user" }
    ).musicPlayCount("song-1")
  ).toBeNull();
  expect(request).toHaveBeenCalledTimes(2);
  const apiRequest=vi.fn<HttpRequester["request"]>(async(url)=>response(String(url).includes("getOpenSubsonicExtensions")?{"subsonic-response":{status:"ok",openSubsonicExtensions:[{name:"formPost",versions:[1]},{name:"apiKeyAuthentication",versions:[1]}]}}:String(url).includes("tokenInfo")?{"subsonic-response":{status:"ok",tokenInfo:{username:"listener"}}}:native({...song,playCount:5},"0.65.0"),String(url)));
  expect((await new NavidromePlayCountClient({request:apiRequest},{...settings,authMode:"apiKey",apiKey:"private-key"}).musicPlayCount("song-1"))?.item.playCount).toBe(5);
  for(const[url,options]of apiRequest.mock.calls){expect(String(url)).not.toContain("private-key");if(options?.method==="POST"){const body=new URLSearchParams(String(options.body));expect(body.get("apiKey")).toBe("private-key");for(const key of ["u","t","s","p"])expect(body.has(key)).toBe(false);}}
});
it("uses the existing Plex server's exact metadata with current cloud token owner, without creating sessions or invoking playback", async () => {
  const request = vi.fn<HttpRequester["request"]>(async (url) =>
    response(String(url).includes("plex.tv") ? { id: 7 } : plex({ viewCount: 3 }), String(url))
  );
  const http = new SafeHttpClient({allowPrivateHosts:[]});
  vi.spyOn(http, "request").mockImplementation(request);
  expect(
    await new MediaServerClient(http, "plex", {
      url: "https://plex.example",
      token: "private-token",
      userId: "7",
    }).musicPlayCount("42")
  ).toMatchObject({ accountId: "7", item: { playCount: 3 } });
  expect(request.mock.calls.map(([url]) => String(url))).toEqual([
    "https://plex.tv/api/v2/user",
    "https://plex.example/library/metadata/42",
    "https://plex.tv/api/v2/user",
  ]);
  for (const [url, options] of request.mock.calls) {
    expect(String(url)).not.toContain("private-token");
    expect(options?.headers?.["X-Plex-Token"]).toBe("private-token");
    expect(options?.method ?? "GET").toBe("GET");
  }
  request.mockClear();
  expect(
    await new MediaServerClient(http, "plex", {
      url: "https://plex.example",
      token: "private-token",
      userId: "8",
    }).musicPlayCount("42")
  ).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
});

it("refuses a real cross-origin credential-form redirect without sending a second request or body",async()=>{
 let received=0;const destination=createServer((req,res)=>{received++;req.resume();res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({"subsonic-response":{status:"ok",user:{username:"listener"}}}));});await new Promise<void>(resolve=>destination.listen(0,"127.0.0.1",resolve));
 const origin=createServer((req,res)=>{req.resume();if(req.url?.includes("getOpenSubsonicExtensions")){res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({"subsonic-response":{status:"ok",openSubsonicExtensions:[{name:"formPost",versions:[1]}]}}));}else{res.writeHead(307,{location:`http://127.0.0.1:${(destination.address() as AddressInfo).port}/collect`});res.end();}});await new Promise<void>(resolve=>origin.listen(0,"127.0.0.1",resolve));
 try{const http=new SafeHttpClient({allowPrivateHosts:["127.0.0.1"],retries:0}),client=new NavidromePlayCountClient(http,{url:`http://127.0.0.1:${(origin.address() as AddressInfo).port}`,apiKey:"",authMode:"password",password:"disposable-password",userId:"listener",clientName:"Existing player",playerId:"existing-player"});expect(await client.musicPlayCount("song-1")).toBeNull();expect(received).toBe(0);}finally{await Promise.all([new Promise<void>((resolve,reject)=>origin.close(error=>error?reject(error):resolve())),new Promise<void>((resolve,reject)=>destination.close(error=>error?reject(error):resolve()))]);}
});

it("refuses redirected or non-200 Plex token-account responses even when they contain an apparently valid account ID",async()=>{
 const http=new SafeHttpClient({allowPrivateHosts:[]}),request=vi.spyOn(http,"request"),client=new MediaServerClient(http,"plex",{url:"https://plex.example",token:"disposable-token",userId:"7"});for(const changed of [{...response({id:7},"https://plex.tv/api/v2/user"),statusCode:307,headers:{location:"https://other.example/account"},json:()=>{throw new Error("Redirect body must not be parsed");}},response({id:7},"https://other.example/account")]){request.mockResolvedValueOnce(changed);expect(await client.musicAccount()).toBeNull();}expect(request).toHaveBeenCalledTimes(2);for(const[url,options]of request.mock.calls){expect(String(url)).toBe("https://plex.tv/api/v2/user");expect(options?.redirect).toBe("manual");}
});
