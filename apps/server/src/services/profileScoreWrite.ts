import { AppError,ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { Db } from "@mediarr/database";
/** Shared with canonical single-profile PUT. Caller holds the global custom-format write fence. */
export async function validateCanonicalProfileScores(trx:Db,value:unknown,knownIds?:ReadonlySet<string>):Promise<Record<string,number>>{
  if(!trx.isTransaction)throw Error("Profile score validation requires an owning transaction");
  if(!value || typeof value!=="object" || Array.isArray(value) || Object.values(value).some(score=>typeof score!=="number" || !Number.isFinite(score)))throw new AppError(ErrorCode.VALIDATION_FAILED,"Custom format scores must be finite numbers",400);
  const ids=knownIds??new Set((await trx.selectFrom("custom_formats").select("id").execute()).map(row=>row.id));
  if(Object.keys(value).some(key=>!ids.has(key)))throw new AppError(ErrorCode.VALIDATION_FAILED,applicationMessage("apiMessage.profile_references_deleted_custom_formats_b1732babdf"),400);
  return value as Record<string,number>;
}
export function nextProfileScoreRevision(previous:string){
  const parsed=Date.parse(previous);if(!Number.isFinite(parsed))throw new AppError(ErrorCode.CONFLICT,applicationMessage("apiMessage.profile_revision_is_invalid_repair_2a6ba65a46"),409);
  return new Date(Math.max(Date.now(),parsed+1)).toISOString();
}
