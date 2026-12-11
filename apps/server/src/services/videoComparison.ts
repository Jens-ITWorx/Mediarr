import { z } from "zod";
import { AppError, ErrorCode, videoComparisonQuerySchema, videoComparisonSchema, type VideoComparison, type VideoComparisonQuery } from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { DecisionEngine, type DecisionPolicy } from "@mediarr/release-engine";
import type { Runtime } from "./runtime.js";
import { loadPolicyById } from "./policy.js";
import { effectiveAudioLanguagesBatch } from "./fileLanguageOverride.js";
import { readVideoComparisonBinding, VideoComparisonIntentUnavailable } from "./videoComparisonBinding.js";
import { videoComparisonDigest, projectVideoComparisonAsset, recordedComparisonFormatScore, recordedComparisonSize, type ComparisonAsset, type ComparisonFormatOverride, type ComparisonAudioOverride, type ComparisonSubtitle } from "./videoComparisonEvidence.js";

export interface VideoComparisonScope { key: string; adult: boolean }
type Resolver = Pick<Runtime, "orchestrator" | "libraryRoots">;
const witness = z.object({ version: z.literal(1), digest: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const candidate = z.object({ groupKey: z.string().min(1).max(512), parsed: z.object({ isFullSeason: z.boolean(), isMultiSeason: z.boolean(), isCompleteSeries: z.boolean(), seasons: z.array(z.number().int()).max(100), episodes: z.array(z.number().int()).max(100), absoluteEpisodes: z.array(z.number().int()).max(100), airDate: z.string().nullable() }).passthrough() }).passthrough();
const ranking = z.object({ representation: z.object({ representationId: z.string().uuid().nullable(), representationSlotKey: z.string().max(200).nullable() }).strict() }).passthrough();
function unavailable(): never { throw new AppError(ErrorCode.NOT_FOUND, "Video comparison evidence is unavailable", 404); }
const bytes = (db: Db, value: ReturnType<typeof sql>) => isPostgresDb(db) ? sql`octet_length(${value})` : sql`length(cast(${value} as blob))`;
const bounded = (db: Db, column: string, limit: number) => sql`case when ${bytes(db, sql.ref(column))}<=${limit} then ${sql.ref(column)} else null end`;
const oversized = (db: Db, columns: [string, number][]) => sql<number>`case when ${sql.join(columns.map(([column, limit]) => sql`${bytes(db, sql.ref(column))}>${limit}`), sql` or `)} then 1 else 0 end`;

function base(q: VideoComparisonQuery, now: Date): VideoComparison {
  return { version: 1, resourceRef: q.resourceRef, attemptId: q.attemptId, snapshotId: q.snapshotId, configFingerprint: q.configFingerprint, representationTag: q.representationTag ?? null, representationSlotKey: q.representationSlotKey ?? null, selection: null, capturedAt: now.toISOString(), fingerprint: null, policyDigest: null, state: "unknown", reasons: [], complete: false, ownershipComplete: false, files: [], candidateGroups: [], candidateGroupsComplete: false, size: { bytes: null, basis: "recorded-media-bytes", physicalIdentityComplete: false, deduplicatedAliases: 0 } };
}
function selectedMapping(selection:NonNullable<VideoComparison["selection"]>,explicit:boolean){
  return selection.kind === "movie"
    ? explicit ? sql`select mf.file_asset_id from movie_representation_files mf where mf.representation_id=${selection.representationId}` : sql`select mf.file_asset_id from movie_edition_files mf where mf.edition_id=${selection.editionId}`
    : explicit ? sql`select ef.file_asset_id from episode_representation_files ef where ef.representation_id=${selection.representationId}` : sql`select ef.file_asset_id from episode_file_mappings ef where ef.episode_identity_id=${selection.itemId}`;
}
/** Privacy is checked over the COMPLETE present mapping, independently of the payload cap. */
async function hiddenSelection(db:Db,scope:VideoComparisonScope,selection:NonNullable<VideoComparison["selection"]>,explicit:boolean):Promise<boolean>{
  if(scope.adult)return false;
  return (await sql`select 1 from adult_scenes a where a.file_asset_id in (select f.id from file_assets f where f.missing_since is null and f.id in (${selectedMapping(selection,explicit)})) limit 1`.execute(db)).rows.length>0;
}
/** Distinct IDs before the65 ceiling; default edition never borrows another edition's files. */
async function selectedFiles(db: Db, selection: NonNullable<VideoComparison["selection"]>, explicit: boolean): Promise<ComparisonAsset[]> {
  const ids=selectedMapping(selection,explicit);
  return (await sql<ComparisonAsset>`select f.id,${bounded(db,"f.path",8192)} path,cast(f.size_bytes as text) size_bytes,${bounded(db,"f.mtime",80)} mtime,${bounded(db,"f.media_info",262144)} media_info,${bounded(db,"f.import_quality",80)} import_quality,${bounded(db,"f.device_id",256)} device_id,${bounded(db,"f.inode",256)} inode,${bounded(db,"f.quick_hash",256)} quick_hash,${oversized(db,[["f.path",8192],["f.media_info",262144],["f.import_quality",80],["f.mtime",80],["f.device_id",256],["f.inode",256],["f.quick_hash",256]])} evidence_oversized from file_assets f where f.missing_since is null and f.id in (${ids}) order by f.id limit 65`.execute(db)).rows;
}
async function hidden(db: Db, scope: VideoComparisonScope, correlations: string[], assets: string[] = []): Promise<boolean> {
  if (scope.adult) return false;
  if (correlations.length && await db.selectFrom("privacy_correlations").select("correlation_id").where("correlation_id","in",correlations).executeTakeFirst()) return true;
  return assets.length > 0 && !!await db.selectFrom("adult_scenes").select("file_asset_id").where("file_asset_id","in",assets).executeTakeFirst();
}
/** All work is consistent bounded DB reads. No seed, provider, filesystem, event or decision write. */
export async function readVideoComparisonResult(db: Db, runtime: Resolver, raw: VideoComparisonQuery, scope: VideoComparisonScope, signal?: AbortSignal, now = new Date()): Promise<VideoComparisonResult> {
  const q = videoComparisonQuerySchema.parse(raw); signal?.throwIfAborted();
  if (!db.isTransaction) { const tx = db.transaction(); return (isPostgresDb(db) ? tx.setIsolationLevel("repeatable read") : tx).execute(trx => readVideoComparisonResult(trx,runtime,q,scope,signal,now)); }
  // Query adapter checks both sides of EVERY awaited DB read, including canonical pure loaders.
  // Kysely Transaction.withPlugin preserves the owning transaction; no later hydration after abort.
  if(signal)db=db.withPlugin({transformQuery:({node})=>{signal.throwIfAborted();return node;},transformResult:async({result})=>{signal.throwIfAborted();return result;}});
  const response = base(q,now); let explicitScope=false;
  const finish = ():VideoComparisonResult => ({comparison:videoComparisonSchema.parse(response),visibility:{explicit:explicitScope}});
  const attempt = await db.selectFrom("search_attempts").select(["id","resource_ref","representation_slot","correlation_id","outcome"]).where("id","=",q.attemptId).where("resource_ref","=",q.resourceRef).where(sql<boolean>`length(correlation_id)<=200`).executeTakeFirst();
  const snapshot = await db.selectFrom("decision_snapshots").select(["id","resource_ref","search_attempt_id","correlation_id",bounded(db,"config_fingerprint",32).as("config_fingerprint"),bounded(db,"policy_version",64).as("policy_version"),bounded(db,"policy",2097152).as("policy"),bounded(db,"ranking",65536).as("ranking"),bounded(db,"candidates",2097152).as("candidates")]).where("id","=",q.snapshotId).where("resource_ref","=",q.resourceRef).where(sql<boolean>`length(correlation_id)<=200`).executeTakeFirst();
  if (!attempt || !snapshot || attempt.resource_ref!==q.resourceRef || snapshot.resource_ref!==q.resourceRef || snapshot.search_attempt_id!==q.attemptId || await hidden(db,scope,[attempt.correlation_id,snapshot.correlation_id])) unavailable();
  signal?.throwIfAborted();
  if (snapshot.config_fingerprint!==q.configFingerprint) { response.state="stale-search";response.reasons=["policy_changed"];return finish(); }
  if (/^(season|seasons|series):/.test(q.resourceRef)) { response.state="not-comparable";response.reasons=["pack_scope"];return finish(); }
  if (!snapshot.policy || !snapshot.policy_version || !snapshot.ranking || !snapshot.candidates || attempt.outcome!=="completed") {response.reasons=["legacy_binding"];return finish();}
  let storedPolicy:DecisionPolicy, storedRanking:z.infer<typeof ranking>, candidates:z.infer<typeof candidate>[];
  try { storedPolicy=JSON.parse(String(snapshot.policy)) as DecisionPolicy; storedRanking=ranking.parse(JSON.parse(String(snapshot.ranking))); candidates=z.array(candidate).max(2000).parse(JSON.parse(String(snapshot.candidates))); }
  catch { response.reasons=["invalid_snapshot"];return finish(); }
  const policyDigest=videoComparisonDigest({policy:storedPolicy}); response.policyDigest=policyDigest;
  if(policyDigest!==snapshot.policy_version || policyDigest.slice(0,16)!==q.configFingerprint){response.reasons=["invalid_snapshot"];return finish();}
  const [kind,itemId]=q.resourceRef.split(":") as ["movie"|"episode",string];
  const item:{identity_id:string;series_identity_id?:string}|undefined=kind==="movie" ? await db.selectFrom("movies").select(["identity_id"]).where("identity_id","=",itemId).executeTakeFirst()
    : await db.selectFrom("episodes").innerJoin("series","series.identity_id","episodes.series_identity_id").select(["episodes.identity_id","episodes.series_identity_id"]).where("episodes.identity_id","=",itemId).executeTakeFirst();
  if(!item)unavailable(); const parentId=item.series_identity_id??itemId;
  // Context/policy loaders are pure, but preflight bounds avoid loading oversized legacy config JSON.
  const configBounds=await sql<{bad:number}>`select case when count(*)>1024 or coalesce(max(${bytes(db,sql.ref("spec"))}),0)>65536 or coalesce(max(${bytes(db,sql.ref("name"))}),0)>200 or coalesce(max(${bytes(db,sql.ref("media_domains"))}),0)>2048 or coalesce(max(${bytes(db,sql.ref("id"))}),0)>200 or coalesce(max(${bytes(db,sql.ref("trash_id"))}),0)>200 or coalesce(max(${bytes(db,sql.ref("created_at"))}),0)>80 or coalesce(max(${bytes(db,sql.ref("updated_at"))}),0)>80 or coalesce(sum(coalesce(${bytes(db,sql.ref("spec"))},0)+coalesce(${bytes(db,sql.ref("name"))},0)+coalesce(${bytes(db,sql.ref("media_domains"))},0)+coalesce(${bytes(db,sql.ref("id"))},0)+coalesce(${bytes(db,sql.ref("trash_id"))},0)+coalesce(${bytes(db,sql.ref("created_at"))},0)+coalesce(${bytes(db,sql.ref("updated_at"))},0)),0)>2097152 then 1 else 0 end bad from custom_formats`.execute(db);
  const owner=await db.selectFrom(kind==="movie"?"movies":"series").select("representation_profile_id").where("identity_id","=",parentId).executeTakeFirst();
  const profileRows=(await sql<{slots:string|null;bad:number}>`select ${bounded(db,"slots",262144)} slots,${oversized(db,[["slots",262144],["name",200],["domain",40],["updated_at",80],["created_at",80],["id",200]])} bad from representation_profiles where ${owner?.representation_profile_id ? sql`id=${owner.representation_profile_id}` : sql`domain=${kind==="movie"?"movie":"series"} and is_default=1`} limit 2`.execute(db)).rows;
  const defaultQuality=await db.selectFrom("quality_profiles").select("id").orderBy("created_at").limit(1).executeTakeFirst(),qualityIds=new Set<string>(defaultQuality?[defaultQuality.id]:[]);
  let profileBudget=profileRows.length<=1;
  for(const row of profileRows){try{if(row.bad||!row.slots)throw new Error("Oversized profile");const slots:unknown=JSON.parse(row.slots);if(!Array.isArray(slots)||slots.length>100)throw new Error("Invalid profile");for(const slot of slots){if(!slot||typeof slot!=="object"||Array.isArray(slot))throw new Error("Invalid slot");const raw=slot as Record<string,unknown>;if(typeof raw.key!=="string"||raw.key.length>200||typeof raw.clientTag==="string"&&raw.clientTag.length>200||typeof raw.rootFolderId==="string"&&raw.rootFolderId.length>200||typeof raw.qualityProfileId==="string"&&raw.qualityProfileId.length>200)throw new Error("Oversized slot metadata");const possible=(q.representationSlotKey===undefined||raw.key===q.representationSlotKey)&&(q.representationTag===undefined||raw.key===q.representationTag||(raw.clientTag??raw.key)===q.representationTag);if(possible&&typeof raw.qualityProfileId==="string")qualityIds.add(raw.qualityProfileId);}}catch{profileBudget=false;}}
  // The canonical default loader orders only by created_at. Bound EVERY tied winner before selectAll.
  const qualityBounds=qualityIds.size?(await sql<{bad:number}>`select case when coalesce(max(${bytes(db,sql.ref("items"))}),0)>262144 or coalesce(max(${bytes(db,sql.ref("quality_groups"))}),0)>262144 or coalesce(max(${bytes(db,sql.ref("format_scores"))}),0)>262144 or coalesce(max(${bytes(db,sql.ref("size_limits"))}),0)>262144 or coalesce(max(${bytes(db,sql.ref("name"))}),0)>200 or coalesce(max(${bytes(db,sql.ref("id"))}),0)>200 or coalesce(max(${bytes(db,sql.ref("audio_policy"))}),0)>262144 or coalesce(max(${bytes(db,sql.ref("cutoff"))}),0)>80 or coalesce(max(${bytes(db,sql.ref("created_at"))}),0)>80 or coalesce(max(${bytes(db,sql.ref("updated_at"))}),0)>80 then 1 else 0 end bad from quality_profiles where id in (${sql.join([...qualityIds])}) or created_at=(select min(created_at) from quality_profiles)`.execute(db)).rows[0]?.bad:1;
  const rootTable=kind==="movie"?sql`movie_representation_root_overrides`:sql`series_representation_root_overrides`,rootOwner=kind==="movie"?sql`movie_identity_id`:sql`series_identity_id`;
  const rootBounds=(await sql<{bad:number}>`select case when count(*)>100 or coalesce(max(${bytes(db,sql.ref("slot_key"))}),0)>200 or coalesce(max(${bytes(db,sql.ref("root_folder_id"))}),0)>200 or coalesce(max(${bytes(db,sql.ref("previous_root_folder_id"))}),0)>200 or coalesce(max(${bytes(db,sql.ref("pending_move_token"))}),0)>64 then 1 else 0 end bad from ${rootTable} where ${rootOwner}=${parentId}`.execute(db)).rows[0]?.bad;
  const settingBounds=(await sql<{bad:number}>`select case when coalesce(max(${bytes(db,sql.ref("value"))}),0)>200 then 1 else 0 end bad from app_settings where key in ('representation.placement','delay.activeProfileId')`.execute(db)).rows[0]?.bad;
  // buildPolicy's legacy no-active executeTakeFirst hydrates ALL delay rows. Budget the actual input.
  const delayBounds=(await sql<{bad:number}>`select case when count(*)>1024 or coalesce(max(${bytes(db,sql.ref("id"))}),0)>200 or coalesce(max(${bytes(db,sql.ref("name"))}),0)>200 or coalesce(max(${bytes(db,sql.ref("preferred_protocol"))}),0)>20 or coalesce(max(${bytes(db,sql.ref("created_at"))}),0)>80 or coalesce(sum(coalesce(${bytes(db,sql.ref("id"))},0)+coalesce(${bytes(db,sql.ref("name"))},0)+coalesce(${bytes(db,sql.ref("preferred_protocol"))},0)+coalesce(${bytes(db,sql.ref("created_at"))},0)),0)>2097152 then 1 else 0 end bad from delay_profiles`.execute(db)).rows[0]?.bad;
  const overrideRootBounds=(await sql<{bad:number}>`select case when coalesce(max(${bytes(db,sql.ref("rf.domain"))}),0)>40 then 1 else 0 end bad from ${rootTable} o join root_folders rf on rf.id=o.root_folder_id where ${rootOwner}=${parentId}`.execute(db)).rows[0]?.bad;
  if(!defaultQuality||configBounds.rows[0]?.bad||qualityBounds||!profileBudget||rootBounds||settingBounds||delayBounds||overrideRootBounds){response.reasons=["invalid_snapshot"];return finish();}
  const requestedSelection={...(q.representationTag!==undefined?{representationTag:q.representationTag}:{}),...(q.representationSlotKey!==undefined?{representationSlotKey:q.representationSlotKey}:{})};
  let context:Awaited<ReturnType<Runtime["orchestrator"]["resolveCurrentDecisionContext"]>>;
  try { context=await runtime.orchestrator.resolveCurrentDecisionContext(q.resourceRef,await loadPolicyById(db,defaultQuality.id),requestedSelection,db); }
  catch(error) { signal?.throwIfAborted(); if (!(error instanceof SyntaxError || error instanceof TypeError || error instanceof Error && ["RepresentationSlotUnresolvedError","VideoRootOverrideError","NoResultError"].includes(error.name))) throw error; response.state="stale-search";response.reasons=["selection_changed"];return finish(); }
  const restrictionBounds=(await sql<{bad:number}>`select case when count(*)>256 or coalesce(max(${bytes(db,sql.ref("alternatives"))}),0)>65536 or coalesce(max(${bytes(db,sql.ref("provenance"))}),0)>65536 or coalesce(max(${bytes(db,sql.ref("name"))}),0)>200 or coalesce(max(${bytes(db,sql.ref("scope_id"))}),0)>256 or coalesce(max(${bytes(db,sql.ref("id"))}),0)>200 or coalesce(max(${bytes(db,sql.ref("scope_type"))}),0)>40 or coalesce(max(${bytes(db,sql.ref("mode"))}),0)>40 or coalesce(max(${bytes(db,sql.ref("created_at"))}),0)>80 or coalesce(max(${bytes(db,sql.ref("updated_at"))}),0)>80 or coalesce(sum(coalesce(${bytes(db,sql.ref("alternatives"))},0)+coalesce(${bytes(db,sql.ref("provenance"))},0)),0)>2097152 then 1 else 0 end bad from release_restrictions where enabled<>0`.execute(db)).rows[0]?.bad;
  const refs=kind==="movie"?[q.resourceRef]:[q.resourceRef,`series:${parentId}`];
  const tags=(await sql<{count:number|string}>`select count(*) count from resource_tags where resource_ref in (${sql.join(refs)})`.execute(db)).rows[0]?.count??0;
  const nativeBounds=kind==="episode"?(await sql<{bad:number}>`select case when ${bytes(db,sql.ref("monitor_policy"))}>65536 then 1 else 0 end bad from series where identity_id=${parentId}`.execute(db)).rows[0]?.bad:0;
  if(restrictionBounds||Number(tags)>1024||nativeBounds){response.reasons=["invalid_snapshot"];return finish();}
  let currentBinding:{version:1;digest:string};try{currentBinding=await readVideoComparisonBinding(db,runtime.libraryRoots,q.resourceRef,requestedSelection,context);}catch(error){if(!(error instanceof VideoComparisonIntentUnavailable))throw error;response.reasons=["ownership_unknown"];return finish();}
  const effective=await new DecisionEngine(db).evaluateCurrent([],{resourceRef:q.resourceRef,domain:kind==="movie"?"movie":"series",title:"",explanationContext:{representationId:storedRanking.representation.representationId,representationSlotKey:context.representationSlotKey??context.representationTag}},context.policy);
  if(videoComparisonDigest({policy:effective.effectivePolicy})!==policyDigest){response.state="stale-search";response.reasons=["policy_changed"];return finish();}
  const slot=context.representationSlotKey??context.representationTag;
  if(attempt.representation_slot!==slot || storedRanking.representation.representationSlotKey!==slot){response.state="stale-search";response.reasons=["selection_changed"];return finish();}
  const eventRows=await db.selectFrom("events").select(["id","correlation_id",bounded(db,"payload",65536).as("payload")]).where("type","=","search.interactive_evaluated").where("resource_ref","=",q.resourceRef).where("correlation_id","=",snapshot.correlation_id).orderBy("id").limit(20).execute();
  let matches=0;for(const event of eventRows){try{const payload=JSON.parse(String(event.payload)) as Record<string,unknown>;if(payload.attemptId!==q.attemptId||payload.snapshotId!==q.snapshotId)continue;const recorded=witness.parse(payload.videoComparisonBinding);if(recorded.digest!==currentBinding.digest){response.state="stale-search";response.reasons=["selection_changed"];return finish();}matches++;}catch{/* Legacy/malformed witness is not reconstructed. */}}
  if(matches!==1){response.reasons=["legacy_binding"];return finish();}
  signal?.throwIfAborted();
  const editions=kind==="movie"?await db.selectFrom("movie_editions").select("id").where("movie_identity_id","=",itemId).where("is_default","=",1).limit(2).execute():[];
  if(kind==="movie"&&editions.length!==1){response.reasons=["ownership_unknown"];return finish();}
  const editionId=editions[0]?.id??null, slotKey=context.binding?.slot.key??"default", explicit=slot!==null; explicitScope=explicit;
  const reps=kind==="movie"?await db.selectFrom("movie_representations").select(["id","slot_key","monitored","quality_profile_id","root_folder_id","status"]).where("edition_id","=",editionId!).orderBy("id").limit(101).execute():await db.selectFrom("episode_representations").select(["id","slot_key","monitored","quality_profile_id","root_folder_id","status"]).where("episode_identity_id","=",itemId).orderBy("id").limit(101).execute();
  const selected=reps.filter(rep=>rep.slot_key===slotKey);
  if(reps.length>100||selected.length>1||!explicit&&reps.some(rep=>rep.slot_key!=="default")){response.reasons=["ownership_unknown"];return finish();}
  const representationId=selected[0]?.id??null;
  if(storedRanking.representation.representationId!==null&&storedRanking.representation.representationId!==representationId){response.state="stale-search";response.reasons=["selection_changed"];return finish();}
  if(explicit&&selected[0]&&context.binding&&(selected[0].root_folder_id!==context.binding.slot.rootFolderId||selected[0].quality_profile_id!==context.binding.slot.qualityProfileId)){response.state="stale-search";response.reasons=["selection_changed"];return finish();}
  const selection:NonNullable<VideoComparison["selection"]>={kind,parentId,itemId,editionId,slotKey,representationId};
  response.selection=selection;
  if(await hiddenSelection(db,scope,selection,explicit))unavailable();
  const assets=await selectedFiles(db,selection,explicit);
  if(await hidden(db,scope,[attempt.correlation_id,snapshot.correlation_id],assets.map(asset=>asset.id)))unavailable();
  if(assets.length>64){response.reasons=["too_many_files"];return finish();}
  if(assets.some(asset=>asset.evidence_oversized)){response.reasons=["analysis_unknown"];return finish();}
  const ids=assets.map(asset=>asset.id);
  const audio=ids.length?(await sql<ComparisonAudioOverride>`select file_asset_id,${bounded(db,"audio_languages",8192)} audio_languages,${bounded(db,"analysed_languages",8192)} analysed_languages,${bounded(db,"file_fingerprint",512)} file_fingerprint,${oversized(db,[["audio_languages",8192],["analysed_languages",8192],["file_fingerprint",512]])} evidence_oversized from file_language_overrides where file_asset_id in (${sql.join(ids)}) order by file_asset_id`.execute(db)).rows:[];
  const formats=ids.length?(await sql<ComparisonFormatOverride>`select file_asset_id,${bounded(db,"format_ids",32000)} format_ids,${bounded(db,"device_id",256)} device_id,${bounded(db,"inode",256)} inode,cast(size_bytes as text) size_bytes,${bounded(db,"quick_hash",256)} quick_hash,active,${oversized(db,[["format_ids",32000],["device_id",256],["inode",256],["quick_hash",256]])} evidence_oversized from file_custom_format_overrides where file_asset_id in (${sql.join(ids)}) order by file_asset_id`.execute(db)).rows:[];
  if([...audio,...formats].some(row=>row.evidence_oversized)){response.reasons=["analysis_unknown"];return finish();}
  const external=ids.length?(await sql<ComparisonSubtitle>`select ${bounded(db,"id",200)} id,media_file_asset_id,${bounded(db,"language",35)} language,kind,${bounded(db,"created_at",80)} created_at,superseded_at,${oversized(db,[["id",200],["language",35],["created_at",80]])} evidence_oversized from subtitle_artifacts where media_file_asset_id in (${sql.join(ids)}) and kind='external' and superseded_at is null order by media_file_asset_id,id limit 8193`.execute(db)).rows:[];
  if(external.length>8192||external.some(row=>row.evidence_oversized)||ids.some(id=>external.filter(row=>row.media_file_asset_id===id).length>128)){response.reasons=["subtitles_incomplete"];return finish();}
  signal?.throwIfAborted();
  const corrections=await effectiveAudioLanguagesBatch(db,assets),byFormat=new Map(formats.map(row=>[row.file_asset_id,row]));
  response.files=assets.map(asset=>projectVideoComparisonAsset(asset,recordedComparisonFormatScore(asset,byFormat.get(asset.id),effective.effectivePolicy,kind==="movie"?"movie":"series"),corrections.get(asset.id),external.filter(row=>row.media_file_asset_id===asset.id),now));
  response.size=recordedComparisonSize(assets);response.ownershipComplete=true;response.state=assets.length?"recorded":"missing";
  response.candidateGroups=candidates.map(value=>{const pack=value.parsed.isFullSeason||value.parsed.isMultiSeason||value.parsed.isCompleteSeries||value.parsed.episodes.length>1||value.parsed.absoluteEpisodes.length>1||value.parsed.seasons.length>1;const unknown=kind==="episode"&&!value.parsed.episodes.length&&!value.parsed.absoluteEpisodes.length&&!value.parsed.airDate;return{groupKey:value.groupKey,comparable:!pack&&!unknown,reason:pack?"pack" as const:unknown?"scope_unknown" as const:null};});response.candidateGroupsComplete=true;
  const reasons=new Set<VideoComparison["reasons"][number]>();for(const file of response.files){if(file.video.state==="stale"||file.audio.state==="stale"||file.subtitles.state==="stale")reasons.add("analysis_stale");if(file.video.state==="unknown"||file.audio.state==="unknown")reasons.add("analysis_unknown");if(file.subtitles.state!=="known")reasons.add("subtitles_incomplete");if(file.formatScore===null)reasons.add("custom_format_unknown");}if(response.size.bytes===null)reasons.add("size_unknown");response.reasons=[...reasons];response.complete=reasons.size===0;
  const emptyIntent=assets.length===0&&explicit&&context.binding!==null;
  const fingerprintSelection=emptyIntent?{...response.selection,representationId:null}:response.selection;
  const fingerprintRepresentation=emptyIntent?{slotKey,rootFolderId:context.binding!.slot.rootFolderId,qualityProfileId:context.binding!.slot.qualityProfileId,monitored:selected[0]?.monitored??1,status:selected[0]?.status??"wanted"}:selected;
  response.fingerprint=videoComparisonDigest({scope:scope.key,q,selection:fingerprintSelection,binding:currentBinding,policyDigest,projectedFiles:response.files,size:response.size,representation:fingerprintRepresentation,ownership:{editionId,itemId,explicit},assets,audio,formats,external,groups:response.candidateGroups});
  signal?.throwIfAborted();return finish();
}

export interface VideoComparisonResult { comparison:VideoComparison;visibility:{explicit:boolean} }
export async function readVideoComparison(db:Db,runtime:Resolver,q:VideoComparisonQuery,scope:VideoComparisonScope,signal?:AbortSignal,now=new Date()):Promise<VideoComparison>{return(await readVideoComparisonResult(db,runtime,q,scope,signal,now)).comparison;}
/** Outside-snapshot confirmation reads ONLY current scope, owner bindings and DISTINCT IDs. */
export async function assertVideoComparisonVisible(db:Db,q:VideoComparisonQuery,comparison:VideoComparison,scope:VideoComparisonScope,visibility:{explicit:boolean}):Promise<void>{
  const snapshot=await db.selectFrom("decision_snapshots").select("correlation_id").where("id","=",q.snapshotId).where("search_attempt_id","=",q.attemptId).where("resource_ref","=",q.resourceRef).executeTakeFirst();
  const attempt=await db.selectFrom("search_attempts").select("correlation_id").where("id","=",q.attemptId).where("resource_ref","=",q.resourceRef).executeTakeFirst();
  if(!snapshot||!attempt||await hidden(db,scope,[snapshot.correlation_id,attempt.correlation_id],comparison.files.map(file=>file.id)))unavailable();
  if(comparison.selection){
    const s=comparison.selection;
    if(s.kind==="episode"&&!await db.selectFrom("episodes").innerJoin("series","series.identity_id","episodes.series_identity_id").select("episodes.identity_id").where("episodes.identity_id","=",s.itemId).where("episodes.series_identity_id","=",s.parentId).executeTakeFirst())unavailable();
    if(s.kind==="movie"){const editions=await db.selectFrom("movie_editions").select("id").where("movie_identity_id","=",s.parentId).where("is_default","=",1).limit(2).execute();if(editions.length!==1||editions[0]!.id!==s.editionId)unavailable();}
    let currentSelection=s;
    if(visibility.explicit){
      const reps=s.kind==="movie"?await db.selectFrom("movie_representations").select("id").where("edition_id","=",s.editionId!).where("slot_key","=",s.slotKey).limit(2).execute():await db.selectFrom("episode_representations").select("id").where("episode_identity_id","=",s.itemId).where("slot_key","=",s.slotKey).limit(2).execute();
      if(reps.length>1||comparison.files.length>0&&reps[0]?.id!==s.representationId)unavailable();
      currentSelection={...s,representationId:reps[0]?.id??null};
    }
    if(await hiddenSelection(db,scope,currentSelection,visibility.explicit))unavailable();
    // Critical unknown carries no file facts/fingerprint; it is not an empty proven mapping.
    if(!comparison.ownershipComplete&&comparison.files.length===0)return;
    const current=(await sql<{id:string}>`select f.id from file_assets f where f.missing_since is null and f.id in (${selectedMapping(currentSelection,visibility.explicit)}) order by f.id limit 65`.execute(db)).rows;
    if(videoComparisonDigest(current.map(file=>file.id))!==videoComparisonDigest(comparison.files.map(file=>file.id)))throw new AppError(ErrorCode.CONFLICT,"Current video files changed; review the comparison again",409);
    if(await hidden(db,scope,[],current.map(file=>file.id)))unavailable();
  }
}
