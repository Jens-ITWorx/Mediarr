import { createHash,randomUUID } from "node:crypto";
import { AppError,ErrorCode,normalizeVideoSearchTitle,videoTitleAliasesSnapshotSchema,videoTitleAliasCreateSchema,type VideoTitleAliasesSnapshot } from "@mediarr/contracts";
import { isPostgresDb,nowIso,type Db } from "@mediarr/database";
import { EventLog } from "@mediarr/jobs";

type Kind="movie"|"series";
const folded=(value:string)=>normalizeVideoSearchTitle(value).toLowerCase();
/** Exact video identity; provider IDs and canonical names are never edited by this service. */
export async function readVideoTitleAliases(db:Db,kind:Kind,id:string):Promise<VideoTitleAliasesSnapshot>{
  if(!db.isTransaction){const tx=db.transaction();return (isPostgresDb(db)?tx.setIsolationLevel("repeatable read"):tx).execute(trx=>readVideoTitleAliases(trx,kind,id));}
  const parent=await db.selectFrom(kind==="movie"?"movies":"series").select("title").where("identity_id","=",id).executeTakeFirst();
  if(!parent)throw new AppError(ErrorCode.NOT_FOUND,"Video title not found",404);
  const aliases=await db.selectFrom("title_aliases").selectAll().where("identity_id","=",id).orderBy("created_at").orderBy("id").limit(21).execute();
  const revision=createHash("sha256").update(JSON.stringify({kind,id,title:parent.title,aliases})).digest("hex");
  return videoTitleAliasesSnapshotSchema.parse({kind,id,canonicalTitle:parent.title,revision,hasMore:aliases.length>20,aliases:aliases.slice(0,20).map(alias=>({id:alias.id,title:alias.title,type:alias.type,language:alias.language,region:alias.region,createdAt:alias.created_at}))});
}
export async function addVideoTitleAlias(db:Db,kind:Kind,id:string,input:unknown,actorId:string,authorize:(trx:Db)=>Promise<void>){
  const body=videoTitleAliasCreateSchema.parse(input);
  return db.transaction().execute(async trx=>{
    await authorize(trx);
    const locked=await trx.updateTable(kind==="movie"?"movies":"series").set(eb=>({updated_at:eb.ref("updated_at")})).where("identity_id","=",id).executeTakeFirst();
    if(Number(locked.numUpdatedRows)===0)throw new AppError(ErrorCode.NOT_FOUND,"Video title not found",404);
    const current=await readVideoTitleAliases(trx,kind,id);
    if(current.revision!==body.expectedRevision)throw new AppError(ErrorCode.CONFLICT,"Search titles changed; refresh and review them again",409);
    if(current.hasMore || current.aliases.length>=20)throw new AppError(ErrorCode.CONFLICT,"The title already has the maximum number of search aliases",409);
    if([current.canonicalTitle,...current.aliases.map(alias=>alias.title)].some(title=>folded(title)===folded(body.title)))throw new AppError(ErrorCode.CONFLICT,"This search title is already recorded",409);
    const addedAliasId=randomUUID();
    await trx.insertInto("title_aliases").values({id:addedAliasId,identity_id:id,title:body.title,type:"aka",language:null,region:null,created_at:nowIso()}).execute();
    await new EventLog(trx).append("video.search_title.added",{resourceRef:`${kind}:${id}`,payload:{aliasId:addedAliasId,title:body.title,actorId}});
    return {snapshot:await readVideoTitleAliases(trx,kind,id),addedAliasId};
  });
}
