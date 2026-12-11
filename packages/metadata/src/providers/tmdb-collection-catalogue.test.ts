import { createServer,type Server } from "node:http";
import { beforeEach,afterEach,describe,expect,it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { TmdbProvider } from "./tmdb.js";
let server:Server,base:string,respond:(path:string)=>unknown;
beforeEach(async()=>{respond=()=>({});server=createServer((req,res)=>{res.writeHead(200,{"content-type":"application/json"}).end(JSON.stringify(respond(new URL(req.url!,"http://fixture").pathname)));});await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));base=`http://127.0.0.1:${(server.address() as {port:number}).port}`;});
afterEach(()=>server.close());
const provider=()=>new TmdbProvider(new SafeHttpClient({allowPrivateHosts:["127.0.0.1"]}),{getApiKey:async()=>"fixture-key",endpoint:base});
describe("explicit TMDB collection choices",()=>{
  it("keeps distinct identities and derives exact film counts only from complete selected detail",async()=>{
    respond=path=>path==="/search/collection"?{total_results:2,results:[{id:100,name:"Similar A",poster_path:"/a.jpg"},{id:200,name:"Similar B"}]}:{id:200,name:"Similar B",parts:[{id:1,title:"First",release_date:"2000-01-01"},{id:2,title:"Second",release_date:"2001-01-01"}]};
    const tmdb=provider(),choices=await tmdb.searchCollections("Similar");expect(choices.hits.map(row=>row.tmdbId)).toEqual(["100","200"]);expect(choices.moreResults).toBe("no");expect((await tmdb.collectionDetails("200")).parts).toHaveLength(2);
  });
  it("never converts malformed parts or external identity evidence to empty/new success",async()=>{
    respond=path=>path.endsWith("external_ids")?{id:1}:{id:100,name:"Incomplete"};const tmdb=provider();await expect(tmdb.collectionDetails("100")).rejects.toThrow(/incomplete/);await expect(tmdb.collectionMovieIdentity("1")).rejects.toThrow(/incomplete/);
    respond=()=>({id:1,imdb_id:"tt1234"});expect(await tmdb.collectionMovieIdentity("1")).toEqual({imdbId:"tt1234",complete:true});
  });
});
