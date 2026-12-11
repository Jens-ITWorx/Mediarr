import {createHash} from "node:crypto";
export interface MusicPlaylistContext{kind:"plex"|"navidrome";accountId:string;serverId:string|null}
export interface MusicPlaylistSnapshot extends MusicPlaylistContext{id:string;title:string;createdAt:string;marker:string|null;private:boolean|null;privacyEvidence:"native-private"|"native-public"|"navidrome-0.64.2-private"|"unknown";itemIds:string[];revision:string}
export type MusicPlaylistCommand=(
 |{action:"create";title:string;itemIds:string[]}
 |{action:"private";playlistId:string;marker:string}
 |{action:"replace"|"append";playlistId:string;itemIds:string[]}
 |{action:"clear";playlistId:string})&{expectedSnapshot?:MusicPlaylistSnapshot};
export interface MusicPlaylistNative{
 context:(signal?:AbortSignal)=>Promise<MusicPlaylistContext>;
 read:(id:string,signal?:AbortSignal,allowUnmarkedEmpty?:boolean)=>Promise<MusicPlaylistSnapshot>;
 write:(command:MusicPlaylistCommand,beforeDispatch:()=>Promise<void>,signal?:AbortSignal)=>Promise<{id:string}>;
}
/** The credentialled mutation request was definitely not invoked. Reads may have occurred. */
export class MusicPlaylistNotSentError extends Error{constructor(){super("Playlist mutation was refused before transport dispatch");this.name="MusicPlaylistNotSentError";}}
const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==="object"&&!Array.isArray(value);
const text=(value:unknown,max=256):value is string=>typeof value==="string"&&value.length>0&&value.length<=max&&!/[\u0000-\u001f\u007f-\u009f]/.test(value);
export const musicPlaylistNativeId=(value:unknown):value is string=>text(value,128)&&/^[a-z0-9._:-]+$/i.test(value);
const count=(value:unknown):value is number=>typeof value==="number"&&Number.isSafeInteger(value)&&value>=0;
function result(value:Omit<MusicPlaylistSnapshot,"revision">):MusicPlaylistSnapshot{return{...value,revision:createHash("sha256").update(JSON.stringify(value)).digest("hex")};}
export function parseNavidromeMusicPlaylist(body:unknown,context:MusicPlaylistContext,expectedId?:string,allowUnmarkedEmpty=false):MusicPlaylistSnapshot|null{
 if(context.kind!=="navidrome"||!object(body)||!object(body["subsonic-response"]))return null;const envelope=body["subsonic-response"],playlist=envelope.playlist;
 if(envelope.status!=="ok"||envelope.type!=="navidrome"||!object(playlist)||!musicPlaylistNativeId(playlist.id)||expectedId!==undefined&&playlist.id!==expectedId||playlist.owner!==context.accountId||playlist.readonly!==false||!text(playlist.name,256)||!text(playlist.created,64)||!Number.isFinite(Date.parse(playlist.created))||!count(playlist.songCount)||playlist.songCount>100)return null;
 const entries=playlist.entry===undefined&&playlist.songCount===0?[]:playlist.entry;if(!Array.isArray(entries)||entries.length!==playlist.songCount)return null;
 const itemIds:string[]=[];for(const entry of entries){if(!object(entry)||!musicPlaylistNativeId(entry.id)||entry.isDir!==false||entry.type!=="music")return null;itemIds.push(entry.id);}
 if(playlist.public!==undefined&&typeof playlist.public!=="boolean")return null;
 const marker=typeof playlist.comment==="string"&&playlist.comment.length<=256?playlist.comment:null;
 if(!allowUnmarkedEmpty&&!marker)return null;if(allowUnmarkedEmpty&&playlist.songCount!==0)return null;
 // Public=false is omitted by Navidrome's concrete bool JSON producer. A marker only becomes
 // authoritative after our separately acknowledged, reviewed public=false update.
 const qualifiedOmission=playlist.public===undefined&&typeof envelope.serverVersion==="string"&&/^0\.64\.2(?: \([a-f0-9]{7,40}\))?$/.test(envelope.serverVersion);
 const privacyEvidence=playlist.public===false?"native-private":playlist.public===true?"native-public":qualifiedOmission?"navidrome-0.64.2-private":"unknown";
 return result({...context,id:playlist.id,title:playlist.name,createdAt:playlist.created,marker,private:playlist.public===false||qualifiedOmission?true:playlist.public===true?false:null,privacyEvidence,itemIds});
}
export function parsePlexMusicPlaylist(metadata:unknown,items:unknown,context:MusicPlaylistContext,expectedId?:string):MusicPlaylistSnapshot|null{
 if(context.kind!=="plex"||!context.serverId||!object(metadata)||!object(metadata.MediaContainer)||!Array.isArray(metadata.MediaContainer.Metadata)||metadata.MediaContainer.Metadata.length!==1||!object(items)||!object(items.MediaContainer))return null;
 const playlist:unknown=metadata.MediaContainer.Metadata[0],container=items.MediaContainer;if(!object(playlist)||!text(playlist.ratingKey,16)||!/^\d+$/.test(playlist.ratingKey)||expectedId!==undefined&&playlist.ratingKey!==expectedId||playlist.type!=="playlist"||playlist.playlistType!=="audio"||playlist.smart!==false||!text(playlist.title,256)||!count(playlist.addedAt)||playlist.addedAt<=0||playlist.addedAt>253402300799||!count(playlist.leafCount)||playlist.leafCount>100)return null;
 const entries=container.Metadata===undefined&&container.size===0?[]:container.Metadata;if(!Array.isArray(entries)||entries.length!==playlist.leafCount||container.size!==entries.length||container.offset!==undefined&&container.offset!==0||container.totalSize!==undefined&&container.totalSize!==entries.length)return null;
 const itemIds:string[]=[];for(const entry of entries){if(!object(entry)||entry.type!=="track"||!text(entry.ratingKey,16)||!/^\d+$/.test(entry.ratingKey))return null;itemIds.push(entry.ratingKey);}
 return result({...context,id:playlist.ratingKey,title:playlist.title,createdAt:new Date(playlist.addedAt*1000).toISOString(),marker:typeof playlist.guid==="string"&&text(playlist.guid,256)?playlist.guid:null,private:null,privacyEvidence:"unknown",itemIds});
}
