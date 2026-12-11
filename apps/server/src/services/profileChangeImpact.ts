import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AppError,ErrorCode,qualityProfileImpactRequestSchema,qualityProfileImpactResponseSchema,type QualityProfileImpactDraft,type QualityProfileImpactResponse } from "@mediarr/contracts";
import { isPostgresDb,type Db } from "@mediarr/database";
import { QUALITIES,type DecisionPolicy,type QualityName } from "@mediarr/release-engine";
import { loadPolicyById } from "./policy.js";
import { readProfileImpactWindow } from "./profileImpactWindow.js";
export type QualityProfileDraft=QualityProfileImpactDraft;
type Input={profileId:string;draft:QualityProfileDraft;expectedUpdatedAt?:string};
type Options={signal?:AbortSignal;assertCurrent?:()=>Promise<void>};
/** Recorded, current Movie/episode upgrade evidence only. No search, saved plan or mutations. */
export async function readQualityProfileImpact(db:Db,input:Input,options:Options={}):Promise<QualityProfileImpactResponse>{
  const parsed=qualityProfileImpactRequestSchema.parse(input);options.signal?.throwIfAborted();await options.assertCurrent?.();
  const read=async(trx:Db)=>{
    options.signal?.throwIfAborted();
    const stored=await trx.selectFrom("quality_profiles").select(["id","updated_at"]).where("id","=",parsed.profileId).executeTakeFirst();
    options.signal?.throwIfAborted();
    if(!stored)throw new AppError(ErrorCode.NOT_FOUND,"Quality profile not found",404);
    if(parsed.expectedUpdatedAt!==undefined && parsed.expectedUpdatedAt!==stored.updated_at)throw new AppError(ErrorCode.CONFLICT,"Quality profile changed; refresh its settings before reviewing impact",409);
    const current=await loadPolicyById(trx,parsed.profileId),known=new Set<string>(QUALITIES);
    options.signal?.throwIfAborted();
    const invalid=[...(parsed.draft.allowed??[]),...(parsed.draft.cutoff?[parsed.draft.cutoff]:[]),...(parsed.draft.qualityGroups??[]).flat()].find(value=>!known.has(value));
    if(invalid)throw new AppError(ErrorCode.VALIDATION_FAILED,applicationMessage("apiMessage.unknown_quality_7a53508a06",{apiValue0:invalid}),400);
    if(parsed.draft.formatScores && Object.keys(parsed.draft.formatScores).some(id=>!current.formats.some(format=>format.id===id)))throw new AppError(ErrorCode.VALIDATION_FAILED,"A selected custom format is unavailable",400);
    const draft:DecisionPolicy={...current,
      ...(parsed.draft.allowed?{allowedQualities:parsed.draft.allowed as QualityName[]}:{}),
      ...(parsed.draft.cutoff?{cutoff:parsed.draft.cutoff as QualityName}:{}),
      ...(parsed.draft.qualityGroups!==undefined?{qualityGroups:parsed.draft.qualityGroups as NonNullable<DecisionPolicy["qualityGroups"]>|null}:{}),
      ...(parsed.draft.upgradesAllowed!==undefined?{upgradesAllowed:parsed.draft.upgradesAllowed}:{}),
      ...(parsed.draft.minFormatScore!==undefined?{minFormatScore:parsed.draft.minFormatScore}:{}),
      ...(parsed.draft.cutoffFormatScore!==undefined?{cutoffFormatScore:parsed.draft.cutoffFormatScore}:{}),
      ...(parsed.draft.formatScores!==undefined?{formatScores:parsed.draft.formatScores}:{}),
    };
    if(!draft.allowedQualities.includes(draft.cutoff))throw new AppError(ErrorCode.VALIDATION_FAILED,applicationMessage("apiMessage.the_cutoff_must_be_one_d5cac06297"),400);
    const searches=await readProfileImpactWindow(trx,current,draft,options.signal);
    const state=(policy:DecisionPolicy)=>({profileId:parsed.profileId,allowed:policy.allowedQualities,cutoff:policy.cutoff,qualityGroups:policy.qualityGroups??null,upgradesAllowed:policy.upgradesAllowed,minFormatScore:policy.minFormatScore,cutoffFormatScore:policy.cutoffFormatScore,formatScores:policy.formatScores});
    return qualityProfileImpactResponseSchema.parse({binding:{profileId:parsed.profileId,updatedAt:stored.updated_at,draft:parsed.draft},impact:{
      area:"quality-profile",before:state(current),after:state(draft),
      affectedEntities:{value:searches.newlyEligible+searches.noLongerEligible,confidence:searches.unknownBefore+searches.unknownAfter>0?"unknown":searches.complete?"known":"estimated"},existingFiles:{value:0,confidence:"known"},
      estimatedOps:{hardlinkPreservingMoves:0,crossDeviceCopies:0,collisions:0,confidence:"estimated"},estimatedDataMovementBytes:{value:0,confidence:"estimated"},
      rollback:{possible:true,note:"Saving the previous values restores the same upgrade eligibility; downloads already started under the new values are not undone."},searches,
    }});
  };
  const result=db.isTransaction?await read(db):await (isPostgresDb(db)?db.transaction().setIsolationLevel("repeatable read"):db.transaction()).execute(read);
  options.signal?.throwIfAborted();await options.assertCurrent?.();options.signal?.throwIfAborted();return result;
}
/** Compatibility for internal callers of the existing Change Planner impact helper. */
export async function planQualityProfileChange(db:Db,input:Input,options:Options={}){return (await readQualityProfileImpact(db,input,options)).impact;}