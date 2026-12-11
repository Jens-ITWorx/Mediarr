import { createHash } from "node:crypto";
import type { CurrentDecisionContext } from "@mediarr/acquisition";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { RepresentationProfileRepository, resolveVideoRoots } from "@mediarr/domain";

/** Digest-only witness in the existing evaluated event, not an authorization or filesystem proof. */
export function videoComparisonBinding(resourceRef: string, selection: { representationTag?: string | null; representationSlotKey?: string | null }, context: CurrentDecisionContext, roots: unknown): { version: 1; digest: string } {
  const value = {
    resourceRef, requestedTag: selection.representationTag ?? null, requestedKey: selection.representationSlotKey ?? null,
    canonicalTag: context.representationTag, canonicalKey: context.representationSlotKey, binding: context.binding, roots,
  };
  return { version: 1, digest: createHash("sha256").update(JSON.stringify(value)).digest("hex") };
}
export class VideoComparisonIntentUnavailable extends Error { constructor() { super("Recorded comparison intent is unavailable"); this.name="VideoComparisonIntentUnavailable"; } }
/** Canonical placement IDs and bounded configured paths, never an FS probe or exposed path. */
export async function readVideoComparisonBinding(db:Db, fallbackRoots:{movie:string;series:string}, resourceRef:string, selection:{representationTag?:string|null;representationSlotKey?:string|null},context:CurrentDecisionContext):Promise<{version:1;digest:string}>{
  const domain=resourceRef.startsWith("movie:")?"movie":"series";
  if(!context.binding){if(fallbackRoots[domain].length>8192)throw new VideoComparisonIntentUnavailable();return videoComparisonBinding(resourceRef,selection,context,{legacyRoot:fallbackRoots[domain]});}
  const profile=await new RepresentationProfileRepository(db).get(context.binding.profileId);if(!profile)throw new VideoComparisonIntentUnavailable();
  const placement=(await db.selectFrom("app_settings").select("value").where("key","=","representation.placement").executeTakeFirst())?.value==="merged"?"merged":"split";
  const ownerId=context.binding.ownerRef.split(":")[1]!;
  const resolved=await resolveVideoRoots(db,{domain,id:ownerId},profile,context.binding.slot.key,placement);
  if(resolved.configuredRootFolderId!==context.binding.slot.rootFolderId)throw new VideoComparisonIntentUnavailable();
  const ids=[...new Set([resolved.configuredRootFolderId,resolved.placementRootFolderId].filter((id):id is string=>id!==null))];
  const size=isPostgresDb(db)?sql`octet_length(path)`:sql`length(cast(path as blob))`;
  const rows=ids.length?(await sql<{id:string;domain:string;path:string|null}>`select id,case when length(domain)<=40 then domain else null end domain,case when ${size}<=8192 then path else null end path from root_folders where id in (${sql.join(ids)}) order by id`.execute(db)).rows:[];
  if(rows.length!==ids.length||rows.some(row=>row.path===null||row.domain!==domain))throw new VideoComparisonIntentUnavailable();
  if(resolved.placementRootFolderId===null&&fallbackRoots[domain].length>8192)throw new VideoComparisonIntentUnavailable();
  return videoComparisonBinding(resourceRef,selection,context,{placement,resolved,rows,fallbackRoot:resolved.placementRootFolderId===null?fallbackRoots[domain]:null});
}
