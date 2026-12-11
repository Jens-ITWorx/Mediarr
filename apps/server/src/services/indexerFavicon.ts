import {createHash,randomUUID} from "node:crypto";
import {inflateSync} from "node:zlib";
import net from "node:net";
import {AppError,ErrorCode} from "@mediarr/contracts";
import {sql,nowIso,isPostgresDb,type Db} from "@mediarr/database";
import {SafeHttpClient,isPrivateAddress,type HttpRequester} from "@mediarr/networking";
import {parseStoredIndexerDefinition} from "@mediarr/indexers";

export const INDEXER_WEBSITE_SETTING="mediarrWebsiteUrl";
export const INDEXER_WEBSITE_REVISION_SETTING="mediarrWebsiteRevision";
const MAX_BYTES=262144,MAX_ENTRIES=64,MAX_FLIGHTS=4;
type Icon={status:"ready";body:Buffer;contentType:"image/png"|"image/x-icon"};
type Fallback={status:"fallback";reasonCode:"website-unknown"|"website-invalid"|"favicon-unavailable"|"favicon-unsupported"|"favicon-busy"};
type Result=Icon|Fallback;
const fallback=(reasonCode:Fallback["reasonCode"]):Fallback=>({status:"fallback",reasonCode});
/** This is a reviewed website origin, never an API host or a caller-provided proxy target. */
export function indexerWebsiteOrigin(value:unknown):string|null{
 if(typeof value!=="string"||value.length>2048||value!==value.trim())return null;
 try{const url=new URL(value),host=url.hostname.replace(/^\[|\]$/g,"");if(url.protocol!=="https:"||url.username||url.password||url.search||url.hash||url.port||host==="localhost"||host.endsWith(".localhost")||(net.isIP(host)&&isPrivateAddress(host)))return null;return url.origin;}catch{return null;}
}
export function normalizeIndexerWebsiteInput(value:unknown):string|null{
 const origin=indexerWebsiteOrigin(value);if(!origin)return null;try{return new URL(String(value)).pathname==="/"?origin:null;}catch{return null;}
}
const crcTable=Array.from({length:256},(_,index)=>{let value=index;for(let bit=0;bit<8;bit++)value=(value&1)?0xedb88320^(value>>>1):value>>>1;return value>>>0;});
function crc32(bytes:Buffer){let crc=0xffffffff;for(const byte of bytes)crc=crcTable[(crc^byte)&255]!^(crc>>>8);return(crc^0xffffffff)>>>0;}
function png(bytes:Buffer):{width:number;height:number}|null{
 if(bytes.length<57||bytes.length>MAX_BYTES||!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return null;
 let offset=8,width=0,height=0,depth=0,channels=0,palette=false,idat=false,idatEnded=false,ended=false;const compressed:Buffer[]=[];
 for(let count=0;count<128&&offset+12<=bytes.length;count++){
  const length=bytes.readUInt32BE(offset),end=offset+12+length;if(end>bytes.length)return null;const kind=bytes.toString("ascii",offset+4,offset+8),data=bytes.subarray(offset+8,offset+8+length);
  if(!/^[A-Za-z]{4}$/.test(kind)||crc32(bytes.subarray(offset+4,offset+8+length))!==bytes.readUInt32BE(offset+8+length))return null;
  if(count===0&&kind!=="IHDR")return null;
  if(kind==="IHDR"){
   if(count!==0||length!==13)return null;width=data.readUInt32BE(0);height=data.readUInt32BE(4);depth=data[8]!;const color=data[9]!;channels=({0:1,2:3,3:1,4:2,6:4} as Record<number,number>)[color]??0;
   if(width<1||height<1||width>256||height>256||!channels||!([0,3].includes(color)?[1,2,4,8,16]:[8,16]).includes(depth)||color===3&&depth===16||data[10]!==0||data[11]!==0||data[12]!==0)return null;
  }else if(kind==="PLTE"){if(idat||palette||length<3||length>768||length%3||[0,4].includes(bytes[25]!)||bytes[25]===3&&length/3>2**depth)return null;palette=true;}
  else if(kind==="IDAT"){if(idatEnded)return null;idat=true;compressed.push(data);}
  else if(kind==="IEND"){if(length!==0||!idat||end!==bytes.length)return null;ended=true;offset=end;break;}
  else{if(idat)idatEnded=true;if(!["tRNS","sRGB","gAMA","cHRM","pHYs","sBIT","bKGD","tIME"].includes(kind))return null;}
  offset=end;
 }
 if(!ended||offset!==bytes.length||bytes[25]===3&&!palette)return null;
 const rowBytes=Math.ceil(width*channels*depth/8),expected=(rowBytes+1)*height;
 try{const decoded=inflateSync(Buffer.concat(compressed),{maxOutputLength:expected+1});if(decoded.length!==expected)return null;for(let row=0;row<height;row++)if(decoded[row*(rowBytes+1)]!>4)return null;}catch{return null;}
 return{width,height};
}
/** Exact native raster envelopes only. Unsupported ICO encodings get a letter fallback. */
export function validateIndexerFavicon(bytes:Buffer,contentType:string):Icon["contentType"]|null{
 if(bytes.length>MAX_BYTES||bytes.length<6)return null;const type=contentType.toLowerCase().split(";")[0]?.trim();
 if(type==="image/png")return png(bytes)?"image/png":null;
 if(type!=="image/x-icon"&&type!=="image/vnd.microsoft.icon")return null;
 const count=bytes.readUInt16LE(4);if(bytes.readUInt16LE(0)!==0||bytes.readUInt16LE(2)!==1||count<1||count>16||bytes.length<6+16*count)return null;
 const spans:{start:number;end:number}[]=[];
 for(let index=0;index<count;index++){
  const position=6+index*16,width=bytes[position]||256,height=bytes[position+1]||256,size=bytes.readUInt32LE(position+8),start=bytes.readUInt32LE(position+12),end=start+size;if(bytes[position+3]!==0||start<6+16*count||size<40||end>bytes.length||spans.some(span=>start<span.end&&end>span.start))return null;
  const data=bytes.subarray(start,end),embedded=png(data);
  if(embedded){if(embedded.width!==width||embedded.height!==height)return null;}
  else{
   if(data.readUInt32LE(0)!==40||data.readInt32LE(4)!==width||data.readInt32LE(8)!==height*2||data.readUInt16LE(12)!==1||![24,32].includes(data.readUInt16LE(14))||data.readUInt32LE(16)!==0||data.readUInt32LE(32)!==0||data.readUInt32LE(36)!==0)return null;
   const bits=data.readUInt16LE(14),xorBytes=Math.ceil(width*bits/32)*4*height,expected=40+xorBytes+Math.ceil(width/32)*4*height;if(data.length!==expected||bytes.readUInt16LE(position+4)!==1||bytes.readUInt16LE(position+6)!==bits||bytes[position+2]!==0||![0,xorBytes].includes(data.readUInt32LE(20)))return null;
  }
  spans.push({start,end});
 }
 spans.sort((a,b)=>a.start-b.start);if(spans[0]!.start!==6+16*count||spans[spans.length-1]!.end!==bytes.length||spans.some((span,index)=>index>0&&span.start!==spans[index-1]!.end))return null;
 return"image/x-icon";
}
async function source(db:Db,id:string){
 const row=await db.selectFrom("indexers").select(["id","protocol","enabled","definition_id",sql<string|null>`case when length(url)<=4096 then url else null end`.as("url"),sql<string|null>`case when length(settings)<=262144 then settings else null end`.as("settings")]).where("id","=",id).executeTakeFirst();if(!row)throw new AppError(ErrorCode.NOT_FOUND,"Indexer not found",404);
 let values:unknown;try{values=JSON.parse(row.settings??"null");}catch{values=null;}
 const setting=values&&typeof values==="object"&&!Array.isArray(values)?Reflect.get(values,INDEXER_WEBSITE_SETTING):undefined;
 let origin=setting!==undefined?normalizeIndexerWebsiteInput(setting):null,reasonCode:Fallback["reasonCode"]=setting!==undefined?"website-invalid":"website-unknown";
 let definitionRevision:string|null=null;
 if(setting===undefined&&row.protocol==="definition"&&row.definition_id){
  const stored=await db.selectFrom("indexer_definitions").select(["id","sha256","schema_valid",sql<string|null>`case when length(yaml)<=524288 then yaml else null end`.as("yaml")]).where("id","=",row.definition_id).executeTakeFirst();
  definitionRevision=createHash("sha256").update(JSON.stringify(stored??null)).digest("hex");
  const definition=stored?.schema_valid===1&&stored.yaml?parseStoredIndexerDefinition(stored.yaml,stored.sha256):null;
  if(definition&&definition.id===row.definition_id&&definition.links.length<=32&&row.url){
   const origins=definition.links.map(indexerWebsiteOrigin),unique=new Set(origins);
   let exact=false;try{exact=definition.links.some(link=>new URL(link).href===new URL(row.url!).href);}catch{/* Invalid configured base has no website authority. */}
   if(exact&&!unique.has(null)&&unique.size===1)origin=origins[0]??null;
  }
 }
 const revision=createHash("sha256").update(JSON.stringify([row,definitionRevision,origin])).digest("hex");if(origin)reasonCode="favicon-unavailable";
 return{origin,revision,reasonCode,source:origin?(setting!==undefined?"operator" as const:"definition" as const):"unknown" as const};
}
export async function readIndexerWebsite(db:Db,id:string){const current=await source(db,id);return{websiteOrigin:current.origin,revision:current.revision,source:current.source};}
/** Preserve every unrelated sealed value; only these two server-owned fields can change. */
export async function saveIndexerWebsite(db:Db,id:string,websiteOrigin:string|null,expectedRevision:string,authorize:(trx:Db)=>Promise<void>){
 const normalized=websiteOrigin===null?null:normalizeIndexerWebsiteInput(websiteOrigin);
 if(websiteOrigin!==null&&!normalized)throw new AppError(ErrorCode.VALIDATION_FAILED,"Configure a public HTTPS website origin without credentials, path, query or fragment",400);
 return db.transaction().execute(async trx=>{
  await authorize(trx);let query=trx.selectFrom("indexers").select(["settings","definition_id"]).where("id","=",id);if(isPostgresDb(trx))query=query.forUpdate().noWait();const row=await query.executeTakeFirst();if(!row)throw new AppError(ErrorCode.NOT_FOUND,"Indexer not found",404);
  if(isPostgresDb(trx)&&row.definition_id)await trx.selectFrom("indexer_definitions").select("id").where("id","=",row.definition_id).forShare().noWait().execute();
  if((await source(trx,id)).revision!==expectedRevision)throw new AppError(ErrorCode.CONFLICT,"Indexer website changed",409);
  if(Buffer.byteLength(row.settings,"utf8")>262144)throw new AppError(ErrorCode.CONFLICT,"Indexer settings require review",409);
  let values:unknown;try{values=JSON.parse(row.settings);}catch{throw new AppError(ErrorCode.CONFLICT,"Indexer settings require review",409);}if(!values||typeof values!=="object"||Array.isArray(values))throw new AppError(ErrorCode.CONFLICT,"Indexer settings require review",409);
  const next={...values,[INDEXER_WEBSITE_REVISION_SETTING]:randomUUID()};if(normalized)Reflect.set(next,INDEXER_WEBSITE_SETTING,normalized);else Reflect.deleteProperty(next,INDEXER_WEBSITE_SETTING);
  const serialized=JSON.stringify(next);if(Buffer.byteLength(serialized,"utf8")>262144)throw new AppError(ErrorCode.CONFLICT,"Indexer settings require review",409);
  const updated=await trx.updateTable("indexers").set({settings:serialized,updated_at:nowIso()}).where("id","=",id).where("settings","=",row.settings).executeTakeFirst();if(Number(updated.numUpdatedRows)!==1)throw new AppError(ErrorCode.CONFLICT,"Indexer website changed",409);await authorize(trx);return readIndexerWebsite(trx,id);
 });
}
export function createIndexerFaviconService(db:Db,http:HttpRequester=new SafeHttpClient({allowPrivateHosts:[],userAgent:"Mediarr/IndexerIcon",timeoutMs:5000,maxResponseBytes:MAX_BYTES,maxRedirects:0,retries:0,maxConcurrencyPerHost:2})){
 const cache=new Map<string,{result:Result;expires:number}>(),flights=new Map<string,{promise:Promise<Result>;controller:AbortController;waiters:number}>();
 async function load(origin:string,signal:AbortSignal):Promise<Result>{
  try{const url=`${origin}/favicon.ico`,response=await http.request(url,{method:"GET",redirect:"manual",headers:{accept:"image/png,image/x-icon,image/vnd.microsoft.icon"},timeoutMs:5000,maxResponseBytes:MAX_BYTES,signal});signal.throwIfAborted();if(response.statusCode!==200||response.url!==url||response.headers["set-cookie"]!==undefined)return fallback("favicon-unavailable");const header=response.headers["content-type"],type=typeof header==="string"?validateIndexerFavicon(response.body,header):null;return type?{status:"ready",contentType:type,body:Buffer.from(response.body)}:fallback("favicon-unsupported");}catch{return fallback("favicon-unavailable");}
 }
 return async(id:string,options:{assertCurrent:()=>Promise<void>;signal?:AbortSignal}):Promise<Result>=>{
  await options.assertCurrent();options.signal?.throwIfAborted();const selected=await source(db,id);let result:Result;
  if(!selected.origin)result=fallback(selected.reasonCode);
  else{
   const key=selected.revision,existing=cache.get(key);if(existing&&existing.expires>Date.now()){cache.delete(key);cache.set(key,existing);result=existing.result;}
   else{
    cache.delete(key);let flight=flights.get(key);
    if(!flight&&flights.size>=MAX_FLIGHTS)result=fallback("favicon-busy");
    else{
     if(!flight){const controller=new AbortController(),entry={controller,waiters:0,promise:Promise.resolve<Result>(fallback("favicon-unavailable"))};const timeout=setTimeout(()=>controller.abort(),5000);entry.promise=load(selected.origin,controller.signal).then(value=>{if(!controller.signal.aborted){cache.set(key,{result:value,expires:Date.now()+(value.status==="ready"?3600000:300000)});while(cache.size>MAX_ENTRIES)cache.delete(cache.keys().next().value!);}return value;}).finally(()=>{clearTimeout(timeout);if(flights.get(key)===entry)flights.delete(key);});flights.set(key,entry);flight=entry;}
     flight.waiters++;let abort:()=>void=()=>undefined;
     try{result=await Promise.race([flight.promise,new Promise<never>((_,reject)=>{abort=()=>reject(new Error("Indexer favicon request cancelled"));options.signal?.addEventListener("abort",abort,{once:true});if(options.signal?.aborted)abort();})]);}finally{options.signal?.removeEventListener("abort",abort);flight.waiters--;if(flight.waiters===0)flight.controller.abort();}
    }
   }
  }
  await options.assertCurrent();options.signal?.throwIfAborted();if((await source(db,id)).revision!==selected.revision)throw new AppError(ErrorCode.CONFLICT,"Indexer website changed",409);await options.assertCurrent();return result;
 };
}
