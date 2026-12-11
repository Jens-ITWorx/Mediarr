import { availableMemberIds } from "./collectionPresence.js";
import { createHash } from "node:crypto";
import { AppError,ErrorCode,collectionMembersReviewSchema,collectionMemberApplySchema,collectionMemberReceiptSchema,type CollectionCatalogueDetail,type CollectionMembersReview,type CollectionPartReview } from "@mediarr/contracts";
import { isPostgresDb,nowIso,sql,type Db } from "@mediarr/database";
import { IdentityRepository,MediaCollectionRepository,RepresentationAssignmentError,withRepresentationWrite } from "@mediarr/domain";
import { EventLog,type JobEngine } from "@mediarr/jobs";
import { addMovieInTransaction } from "./movieAdd.js";
import { validateReviewedRepresentationSelection } from "./representationSelection.js";
import { tagsFor } from "./compat.js";
import { catalogueRevision } from "./collectionCatalogue.js";
import { lockCollectionAliasWrites } from "./collectionCatalogueCreate.js";
export type CollectionIdentityEvidence=Map<string,{imdbId:string|null;complete:boolean}>;
const digest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const conflict:(message:string)=>never=(message)=>{throw new AppError(ErrorCode.CONFLICT,message,409);};
async function usableSetup(db:Db,representationProfileId:string|null){
  try{const profile=await validateReviewedRepresentationSelection(db,"movie",{representationProfileId});
    return {usable:!!profile?.slots.length && profile.slots.filter(slot=>slot.required).every(slot=>slot.rootFolderId!==null),profile};
  }catch(error){if(error instanceof AppError || error instanceof RepresentationAssignmentError)return {usable:false,profile:null};throw error;}
}
async function partReview(db:Db,part:CollectionCatalogueDetail["parts"][number],identities:CollectionIdentityEvidence,detailRevision:string,signal?:AbortSignal):Promise<CollectionPartReview>{
  signal?.throwIfAborted();
  const evidence=identities.get(part.tmdbId),known=await new IdentityRepository(db).findByExternalAlias("tmdb","movie",part.tmdbId);
  signal?.throwIfAborted();
  const imdb=evidence?.imdbId?await db.selectFrom("external_aliases").select("identity_id").where("value","=",evidence.imdbId).where(eb=>eb.or([eb("namespace","=","imdb"),eb.and([eb("provider","=","imdb"),eb("namespace","=","movie")])])).execute():[];
  signal?.throwIfAborted();
  const aliases=[...new Set([...known,...imdb.map(row=>row.identity_id)])].sort();
  let state:CollectionPartReview["state"]="not_registered",movieId:string|null=null,monitored:boolean|null=null,hasRecordedFile:boolean|null=null,setup:CollectionPartReview["setup"]="needs_review",reason:CollectionPartReview["reason"]=null;
  let libraryTitle:string|null=null;
  let movie:unknown=null,files:unknown[]=[],profile:unknown=null,tags:unknown[]=[];
  if(!evidence?.complete){state="unknown";setup="unknown";}
  else if(aliases.length>1){state="unknown";reason="alias_conflict";setup="unknown";}
  else if(aliases[0]){
    movieId=aliases[0];const row=await db.selectFrom("movies").selectAll().where("identity_id","=",movieId).executeTakeFirst();movie=row??null;libraryTitle=row?.title??null;signal?.throwIfAborted();
    if(!row){state="unknown";reason="invalid_identity";setup="unknown";}
    else if(row.monitored!==0 && row.monitored!==1){state="unknown";reason="invalid_monitoring";setup="unknown";}
    else{
      monitored=row.monitored===1;
      const recorded=(await sql<{id:string;missing_since:string|null}>`select f.id,f.missing_since from movie_editions e join movie_representation_files mf on mf.representation_id in (select r.id from movie_representations r where r.edition_id=e.id) join file_assets f on f.id=mf.file_asset_id where e.movie_identity_id=${movieId}
        union select f.id,f.missing_since from movie_editions e join movie_edition_files mf on mf.edition_id=e.id join file_assets f on f.id=mf.file_asset_id where e.movie_identity_id=${movieId}`.execute(db)).rows;
      signal?.throwIfAborted();files=[...recorded].sort((a,b)=>a.id.localeCompare(b.id));hasRecordedFile=(await availableMemberIds(db,[{resourceRef:`movie:${movieId}`}])).has(movieId);
      signal?.throwIfAborted();const valid=await usableSetup(db,row.representation_profile_id);signal?.throwIfAborted();profile=valid.profile;setup=valid.usable?"usable":"needs_review";
      tags=(await tagsFor(db,`movie:${movieId}`)).sort((a,b)=>a-b);
      signal?.throwIfAborted();state=hasRecordedFile?"registered_with_recorded_file":monitored?"registered_monitored_no_recorded_file":"registered_unmonitored";
    }
  }
  return {...part,revision:digest({detailRevision,part,evidence,aliases,movie,files,profile,tags}),state,movieId,libraryTitle,monitored,hasRecordedFile,setup,reason};
}
async function currentCollection(db:Db,id:string,detail:CollectionCatalogueDetail){
  const collection=await new MediaCollectionRepository(db).get(id);
  if(!collection)throw new AppError(ErrorCode.NOT_FOUND,"Collection not found",404);
  if(collection.domain!=="movie" || collection.provider!=="tmdb" || collection.externalRef!==detail.tmdbId)conflict("The current collection provider identity changed; refresh it");
  const holders=await new IdentityRepository(db).findByExternalAlias("tmdb","collection",detail.tmdbId);
  if(holders.length!==1 || holders[0]!==id)conflict("The collection provider alias requires identity review");
  return collection;
}
export async function reviewCollectionMembers(db:Db,id:string,detail:CollectionCatalogueDetail,identities:CollectionIdentityEvidence,offset=0,signal?:AbortSignal):Promise<CollectionMembersReview>{
  signal?.throwIfAborted();if(!db.isTransaction)return (isPostgresDb(db)?db.transaction().setIsolationLevel("repeatable read"):db.transaction()).execute(trx=>reviewCollectionMembers(trx,id,detail,identities,offset,signal));
  const collection=await currentCollection(db,id,detail),items=[],detailRevision=catalogueRevision(detail);
  for(const part of detail.parts.slice(offset,offset+25)){signal?.throwIfAborted();items.push(await partReview(db,part,identities,detailRevision,signal));}
  signal?.throwIfAborted();return collectionMembersReviewSchema.parse({collectionId:id,collectionRevision:collection.revision,providerId:detail.tmdbId,offset,limit:25,total:detail.parts.length,nextOffset:offset+items.length<detail.parts.length?offset+items.length:null,items});
}
/** One explicitly reviewed Add/Follow, never an acquisition request. Caller progresses at most25. */
export async function applyCollectionMember(db:Db,engine:JobEngine,id:string,detail:CollectionCatalogueDetail,identities:CollectionIdentityEvidence,input:unknown,actorId:string,authorize:(trx:Db)=>Promise<void>){
  const detailRevision=catalogueRevision(detail),body=collectionMemberApplySchema.parse(input),part=detail.parts.find(value=>value.tmdbId===body.tmdbId);if(!part)conflict("The reviewed provider part is no longer in this collection");
  return withRepresentationWrite(db,async trx=>{
    await authorize(trx);await lockCollectionAliasWrites(trx);
    let lock=trx.selectFrom("media_collections").select("identity_id").where("identity_id","=",id);if(isPostgresDb(trx))lock=lock.forUpdate().noWait();await lock.executeTakeFirst();
    const collection=await currentCollection(trx,id,detail),correlationId=`collection-member:${id}:${body.operationId}`,requestDigest=digest(body);
    const previous=await trx.selectFrom("events").select("payload").where("type","=","collection.member.added_or_followed").where("resource_ref","=",`collection:${id}`).where("correlation_id","=",correlationId).limit(2).execute();
    if(previous.length){try{const recorded=JSON.parse(previous[0]!.payload??"null") as {actorId?:unknown;requestDigest?:unknown;receipt?:unknown};const receipt=collectionMemberReceiptSchema.parse(recorded.receipt);if(previous.length!==1 || recorded.actorId!==actorId || recorded.requestDigest!==requestDigest || receipt.collectionId!==id || receipt.tmdbId!==body.tmdbId || receipt.operationId!==body.operationId)throw Error("mismatch");return receipt;}catch{conflict("This operation identity has different recorded input");}}
    if(collection.revision!==body.expectedCollectionRevision)conflict("Collection membership changed; review it again");
    const candidate=await partReview(trx,part,identities,detailRevision);
    if(candidate.movieId && isPostgresDb(trx))await trx.selectFrom("movies").select("identity_id").where("identity_id","=",candidate.movieId).forUpdate().noWait().execute();
    const before=await partReview(trx,part,identities,detailRevision);if(before.revision!==body.expectedPartRevision)conflict("The selected film changed; review its current state");
    if(before.state!=="not_registered" && before.state!=="registered_unmonitored")conflict("Only unregistered or unmonitored films can be added or followed");
    let movieId=before.movieId,action:"added"|"followed"="followed",enrichment:"queued"|"not_needed"="not_needed";
    if(before.state==="not_registered"){
      if(!body.setup)throw new AppError(ErrorCode.VALIDATION_FAILED,"Review setup and tags before adding a new Movie",400);
      const selected=await validateReviewedRepresentationSelection(trx,"movie",body.setup);if(!selected?.slots.length || selected.slots.filter(slot=>slot.required).some(slot=>slot.rootFolderId===null))conflict("Review a usable Movie setup with destination roots");
      const added=await addMovieInTransaction(trx,{title:part.title,...(part.year!==null?{year:part.year}:{}),tmdbId:part.tmdbId,monitored:true,...body.setup});if(added.existed)conflict("This provider film was registered concurrently; review it");movieId=added.id;action="added";
      const imdbId=identities.get(part.tmdbId)?.imdbId;if(imdbId && (await new IdentityRepository(trx).setExternalAlias(movieId,{provider:"imdb",namespace:"movie",value:imdbId})).conflictId)conflict("This IMDb identity was registered concurrently; review the existing film");
      await engine.enqueueInTransaction(trx,"library.enrich",{identityId:movieId,kind:"movie",title:part.title,year:part.year},{correlationId,resourceRef:`movie:${movieId}`,idempotencyKey:`library-enrich:${movieId}`,workload:"enrichment",maxAttempts:5});enrichment="queued";
    }else{
      if(body.setup!==undefined)throw new AppError(ErrorCode.VALIDATION_FAILED,"Follow retains existing configuration; do not submit a replacement setup",400);
      if(!movieId)conflict("The current Movie identity is unavailable");
      if(before.setup!=="usable")conflict("Review this existing Movie's setup in its normal editor, then refresh the collection review");
      const valid=await usableSetup(trx,(await trx.selectFrom("movies").select("representation_profile_id").where("identity_id","=",movieId).executeTakeFirstOrThrow()).representation_profile_id);if(!valid.usable)conflict("Review a usable Movie setup before following");
      const updated=await trx.updateTable("movies").set({monitored:1,updated_at:nowIso()}).where("identity_id","=",movieId).where("monitored","=",0).executeTakeFirst();if(Number(updated.numUpdatedRows)!==1)conflict("Movie monitoring changed during review");
    }
    if(!movieId)throw Error("Canonical Add did not produce a Movie identity");
    let collectionRevision=collection.revision;
    if(!collection.members.some(member=>member.resourceRef===`movie:${movieId}`)){
      const updated=await new MediaCollectionRepository(trx).replaceMembersInCurrentTransaction(id,[...collection.members,{resourceRef:`movie:${movieId}`,memberIdentityId:movieId,title:part.title,year:part.year}],{expectedRevision:collection.revision,createdBy:actorId});if(!updated)conflict("Collection disappeared");collectionRevision=updated.revision;
    }
    await authorize(trx);
    const receipt=collectionMemberReceiptSchema.parse({collectionId:id,tmdbId:part.tmdbId,operationId:body.operationId,action,movieId,collectionRevision,enrichment});
    await new EventLog(trx).append("collection.member.added_or_followed",{resourceRef:`collection:${id}`,correlationId,payload:{actorId,requestDigest,receipt}});return receipt;
  });
}
