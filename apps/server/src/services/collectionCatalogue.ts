import { collectionCatalogueDetailSchema,collectionCatalogueSearchSchema,type CollectionCatalogueDetail } from "@mediarr/contracts";
import type { Runtime } from "./runtime.js";
import { createHash } from "node:crypto";
export const catalogueRevision=(value:CollectionCatalogueDetail)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** Completed public metadata only; cancelled/failed reads are never cached as empty success. */
export class CollectionCatalogue {
  private readonly identities=new Map<string,{until:number;value:{imdbId:string|null;complete:boolean}}>();
  private readonly details=new Map<string,{until:number;value:CollectionCatalogueDetail}>();
  private readonly searches=new Map<string,{until:number;value:Awaited<ReturnType<Runtime["tmdb"]["searchCollections"]>>}>();
  constructor(private readonly runtime:Pick<Runtime,"tmdb"|"metadataGovernor">){}
  async movieIdentity(id:string,signal?:AbortSignal):Promise<{imdbId:string|null;complete:boolean}>{
    signal?.throwIfAborted();this.prune(this.identities);const cached=this.identities.get(id);if(cached)return cached.value;
    try{const value=await this.runtime.metadataGovernor.schedule("tmdb","foreground",()=>{signal?.throwIfAborted();return this.runtime.tmdb.collectionMovieIdentity(id,signal);});signal?.throwIfAborted();this.identities.set(id,{until:Date.now()+60000,value});return value;}
    catch{signal?.throwIfAborted();return {imdbId:null,complete:false};}
  }
  private prune<T>(cache:Map<string,{until:number;value:T}>){for(const [key,row] of cache)if(row.until<=Date.now())cache.delete(key);while(cache.size>=100)cache.delete(cache.keys().next().value!);}
  async detail(id:string,signal?:AbortSignal):Promise<CollectionCatalogueDetail>{
    signal?.throwIfAborted();this.prune(this.details);const cached=this.details.get(id);if(cached)return cached.value;
    const value=collectionCatalogueDetailSchema.parse(await this.runtime.metadataGovernor.schedule("tmdb","foreground",()=>{signal?.throwIfAborted();return this.runtime.tmdb.collectionDetails(id,signal);}));
    signal?.throwIfAborted();
    let retained=[...this.details.values()].reduce((sum,row)=>sum+row.value.parts.length,0);
    while(this.details.size && (this.details.size>=100 || retained+value.parts.length>10000)){
      const oldest=this.details.keys().next().value!;retained-=this.details.get(oldest)!.value.parts.length;this.details.delete(oldest);
    }
    this.details.set(id,{until:Date.now()+60000,value});return value;
  }
  async search(query:string,signal?:AbortSignal){
    signal?.throwIfAborted();if(!(await this.runtime.tmdb.isConfigured()))return collectionCatalogueSearchSchema.parse({q:query,configured:false,limit:5,moreResults:"unknown",results:[]});
    signal?.throwIfAborted();this.prune(this.searches);let found=this.searches.get(query)?.value;
    if(!found){found=await this.runtime.metadataGovernor.schedule("tmdb","foreground",()=>{signal?.throwIfAborted();return this.runtime.tmdb.searchCollections(query,signal);});signal?.throwIfAborted();this.searches.set(query,{until:Date.now()+60000,value:found});}
    const results=[];
    // At most the five visible choices are hydrated, through the existing provider governor.
    for(const hit of found.hits.slice(0,5)){
      signal?.throwIfAborted();try{const detail=await this.detail(hit.tmdbId,signal);results.push({...hit,title:detail.title,posterUrl:detail.posterUrl??hit.posterUrl,filmCount:detail.parts.length,revision:catalogueRevision(detail),dataState:"known" as const});}
      catch{signal?.throwIfAborted();results.push({...hit,filmCount:null,revision:null,dataState:"unknown" as const});}
    }
    return collectionCatalogueSearchSchema.parse({q:query,configured:true,limit:5,moreResults:found.moreResults,results});
  }
}
