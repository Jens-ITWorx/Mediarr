import { AppError, ErrorCode, type VideoComparisonQuery, type VideoComparisonReview } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { Runtime } from "./runtime.js";
import { readVideoComparisonResult, assertVideoComparisonVisible, type VideoComparisonScope } from "./videoComparison.js";
type Resolver=Pick<Runtime,"orchestrator"|"libraryRoots">;
/** Explicit manual review only. Legacy callers remain a separate existing acquisition path. */
export async function assertVideoComparisonReview(db:Db,runtime:Resolver,q:VideoComparisonQuery,groupKey:string,review:VideoComparisonReview,scope:VideoComparisonScope):Promise<void>{
  const result=await readVideoComparisonResult(db,runtime,q,scope),comparison=result.comparison;
  await assertVideoComparisonVisible(db,q,comparison,scope,result.visibility);
  if(!comparison.fingerprint||comparison.fingerprint!==review.fingerprint||!comparison.candidateGroups.some(group=>group.groupKey===groupKey&&group.comparable))throw new AppError(ErrorCode.CONFLICT,"Current video evidence changed or is not comparable; review it again before acquiring",409,{reason:"VIDEO_COMPARISON_CHANGED"});
}
