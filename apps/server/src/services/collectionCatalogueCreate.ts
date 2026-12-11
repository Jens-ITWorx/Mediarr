import { createHash } from "node:crypto";
import { AppError,ErrorCode,collectionCatalogueCreateSchema,collectionCatalogueCreateReceiptSchema,type CollectionCatalogueDetail } from "@mediarr/contracts";
import { isPostgresDb,sql,type Db } from "@mediarr/database";
import { IdentityRepository,MediaCollectionRepository,withRepresentationWrite } from "@mediarr/domain";
import { EventLog } from "@mediarr/jobs";
import { catalogueRevision } from "./collectionCatalogue.js";
/** A short DB fence also covers legacy alias writers that do not join representation admission. */
export async function lockCollectionAliasWrites(trx:Db){
  if(!trx.isTransaction)throw Error("Collection alias admission requires an owning transaction");
  // SQLite's representation admission already owns its sole writer; PG must fence INSERT gaps.
  if(isPostgresDb(trx))await sql`lock table external_aliases in share row exclusive mode nowait`.execute(trx);
}
export async function createReviewedCollection(db:Db,detail:CollectionCatalogueDetail,input:unknown,actorId:string,authorize:(trx:Db)=>Promise<void>){
  const body=collectionCatalogueCreateSchema.parse(input),revision=catalogueRevision(detail),digest=createHash("sha256").update(JSON.stringify(body)).digest("hex");
  if(body.tmdbId!==detail.tmdbId)throw new AppError(ErrorCode.CONFLICT,"Collection catalogue identity changed",409);
  return withRepresentationWrite(db,async trx=>{
    await authorize(trx);await lockCollectionAliasWrites(trx);
    const correlationId=`collection-catalogue:${body.tmdbId}:${body.operationId}`,resourceRef=`collection-catalogue:${body.tmdbId}`;
    const previous=await trx.selectFrom("events").select("payload").where("type","=","collection.catalogue.added").where("correlation_id","=",correlationId).where("resource_ref","=",resourceRef).limit(2).execute();
    if(previous.length){try{const row=JSON.parse(previous[0]!.payload??"null") as {actorId?:unknown;digest?:unknown;receipt?:unknown},receipt=collectionCatalogueCreateReceiptSchema.parse(row.receipt);if(previous.length!==1 || row.actorId!==actorId || row.digest!==digest || receipt.operationId!==body.operationId || receipt.tmdbId!==body.tmdbId || receipt.reviewedCatalogueRevision!==body.expectedCatalogueRevision)throw Error("mismatch");return receipt;}catch{throw new AppError(ErrorCode.CONFLICT,"Operation identity has different recorded input",409);}}
    if(body.expectedCatalogueRevision!==revision)throw new AppError(ErrorCode.CONFLICT,"Collection catalogue changed; review your chosen result",409);
    const existing=await new IdentityRepository(trx).findByExternalAlias("tmdb","collection",detail.tmdbId);if(existing.length>1)throw new AppError(ErrorCode.CONFLICT,"Collection identity is ambiguous",409);
    let collectionId=existing[0];if(collectionId){const current=await new MediaCollectionRepository(trx).get(collectionId);if(!current || current.domain!=="movie" || current.provider!=="tmdb" || current.externalRef!==detail.tmdbId)throw new AppError(ErrorCode.CONFLICT,"Collection alias requires identity review",409);}
    else collectionId=await new MediaCollectionRepository(trx).create({domain:"movie",title:detail.title,provider:"tmdb",externalRef:detail.tmdbId,monitored:false,monitorMode:"none",members:[]});
    await authorize(trx);const receipt=collectionCatalogueCreateReceiptSchema.parse({collectionId,tmdbId:body.tmdbId,reviewedCatalogueRevision:revision,operationId:body.operationId,existed:existing.length===1});
    await new EventLog(trx).append("collection.catalogue.added",{correlationId,resourceRef,payload:{actorId,digest,receipt}});return receipt;
  });
}
