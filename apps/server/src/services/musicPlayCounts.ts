import {projectMusicPlayCountObservations} from "./musicPlayCountObservationProjection.js";
import {musicCountDatabaseSources} from "./musicPlayCountDatabase.js";
import type { JobContext } from "@mediarr/jobs";
import {musicPlayCountScopeSchema,selectMusicPlayCountCatalog,type MusicPlayCountScope,type MusicCountEntry} from "./musicPlayCountCatalog.js";
import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import {
  isPostgresDb,
  nowIso,
  sql,
  type Db,
  type MusicPlayCountBindingsTable,
} from "@mediarr/database";
import {
  validMusicRemoteId,
  type MusicPlayCountRead,
  type MusicPlayCountItem,
} from "@mediarr/integrations";
import { readMusicRenditionFileProof } from "./musicRename.js";
import {
  containPath,
  isWithin,
  realPathAllowingMissing,
  type RegisteredRoot,
} from "@mediarr/storage";
import { toServerPath } from "./mediaServerDrift.js";

export type MusicPlayCountsRead = (
  integrationId: string,
  remoteItemId: string,
  signal?: AbortSignal
) => Promise<MusicPlayCountRead | null>;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const settingsSchema = z.object({
  userId: z.string().min(1).max(128),
  pathMappings: z
    .array(
      z
        .object({
          mediarrPath: z.string().min(1).max(8192),
          serverPath: z.string().min(1).max(8192),
        })
        .strict()
    )
    .max(32)
    .default([]),
});
class SourceUnknown extends Error {
  constructor(readonly reasonCode: string) {
    super("Current music source is unavailable");
  }
}
function unknown(reason: string): never {
  throw new SourceUnknown(reason);
}
function changed(): never {
  throw new AppError(
    ErrorCode.CONFLICT,
    "Music play-count binding or source changed. Refresh and review again.",
    409
  );
}
const bounded = (db: Db, column: string, limit: number) => {
  const ref = sql.ref(column);
  const bytes = isPostgresDb(db) ? sql`octet_length(${ref})` : sql`length(cast(${ref} as blob))`;
  return sql<string | null>`case when ${bytes} <= ${limit} then ${ref} else null end`;
};
async function configuration(db: Db, integrationId: string) {
  const row = await db
    .selectFrom("integrations")
    .select(["id", "kind", "name", "enabled", bounded(db, "settings", 262144).as("settings")])
    .where("id", "=", integrationId)
    .executeTakeFirst();
  if (!row || !["plex", "navidrome"].includes(row.kind) || row.enabled !== 1 || !row.settings)
    unknown("music-count-connection-unavailable");
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.settings);
  } catch {
    unknown("music-count-config-unavailable");
  }
  const settings = settingsSchema.safeParse(parsed);
  if (
    !settings.success ||
    (row.kind !== "plex" && row.kind !== "navidrome") ||
    (row.kind === "plex" && !/^[1-9]\d{0,15}$/.test(settings.data.userId))
  )
    unknown("music-count-config-unavailable");
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    userId: settings.data.userId,
    mappings: settings.data.pathMappings,
    revision: digest([row.id, row.kind, row.enabled, row.settings]),
  };
}
async function sourceDatabase(db:Db,fileId:string,roots:RegisteredRoot[]){
 const current=(await musicCountDatabaseSources(db,[fileId],roots)).get(fileId);
 if(!current?.snapshot)unknown(current?.reasonCode??"current-music-binding-unavailable");
 return current.snapshot;
}
async function source(db:Db,fileId:string,roots:RegisteredRoot[]){
 const snapshot=await sourceDatabase(db,fileId,roots),{file,owner,aliases}=snapshot;
  await containPath(
    file.path,
    roots.filter((root) => root.kind === "library" && root.domain === owner.domain)
  ).catch(() => unknown("registered-source-unavailable"));
  const stat = await lstat(file.path, { bigint: true }).catch(() =>
    unknown("current-source-unavailable")
  );
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    String(stat.dev) !== file.device_id ||
    String(stat.ino) !== file.inode ||
    Number(stat.size) !== Number(file.size_bytes) ||
    new Date(Number(stat.mtimeMs)).toISOString() !== file.mtime
  )
    unknown("source-identity-changed");
  for (const root of roots.filter((root) => root.domain === "adult")) {
    const privatePath = await realPathAllowingMissing(root.path);
    for (const alias of aliases)
      if (isWithin(privatePath, await realPathAllowingMissing(alias.path!)))
        unknown("source-visibility-unavailable");
  }
  const final = await lstat(file.path, { bigint: true }).catch(() =>
    unknown("current-source-unavailable")
  );
  const physical = {
    deviceId: String(stat.dev),
    inode: String(stat.ino),
    sizeBytes: Number(stat.size),
    mtimeNs: String(stat.mtimeNs),
    ctimeNs: String(stat.ctimeNs),
    linkCount: String(stat.nlink),
  };
  if (
    String(final.dev) !== physical.deviceId ||
    String(final.ino) !== physical.inode ||
    String(final.size) !== String(physical.sizeBytes) ||
    String(final.mtimeNs) !== physical.mtimeNs ||
    String(final.ctimeNs) !== physical.ctimeNs ||
    final.isSymbolicLink()
  )
    unknown("source-identity-changed");
 let proof:unknown=null;
 if(owner.representationId){try{proof=await readMusicRenditionFileProof(db,{albumIdentityId:owner.parentId,editionId:owner.editionId,representationId:owner.representationId,trackId:owner.identityId,fileAssetId:fileId});}catch{unknown("music-rendition-needs-review");}}
 return{...snapshot,databaseRevision:snapshot.revision,revision:digest({database:snapshot.revision,physical,proof})};
}
function exactRemote(
  config: Awaited<ReturnType<typeof configuration>>,
  local: Awaited<ReturnType<typeof source>>,
  remote: MusicPlayCountRead | null,
  remoteId: string
): boolean {
  if (
    !remote ||
    remote.accountId !== config.userId ||
    remote.item.id !== remoteId ||
    remote.item.files.length !== 1
  )
    return false;
  let expected: string;
  try {
    expected = toServerPath(local.file.path!, config.mappings);
  } catch {
    return false;
  }
  const file = remote.item.files[0]!;
  try {
    const received = toServerPath(file.path, []);
    if (received !== expected || file.sizeBytes !== Number(local.file.size_bytes)) return false;
    if (config.mappings.length) {
      const candidates = config.mappings
        .map((mapping) => ({
          from: toServerPath(mapping.serverPath, []),
          to: toServerPath(mapping.mediarrPath, []),
        }))
        .filter((mapping) =>
          mapping.from === "/"
            ? received.startsWith("/")
            : received === mapping.from || received.startsWith(mapping.from + "/")
        )
        .sort((a, b) => b.from.length - a.from.length);
      const first = candidates[0];
      if (!first) return false;
      const values = candidates
        .filter((candidate) => candidate.from.length === first.from.length)
        .map((candidate) => {
          const suffix = received.slice(candidate.from.length).replace(/^\/+/, "");
          return suffix ? `${candidate.to === "/" ? "" : candidate.to}/${suffix}` : candidate.to;
        });
      if (new Set(values).size !== 1 || values[0] !== toServerPath(local.file.path!, []))
        return false;
    }
  } catch {
    return false;
  }
  return true;
}
async function binding(db: Db, integrationId: string, fileId: string) {
  return (
    (await db
      .selectFrom("music_play_count_bindings")
      .selectAll()
      .where("integration_id", "=", integrationId)
      .where("file_asset_id", "=", fileId)
      .executeTakeFirst()) ?? null
  );
}
function progress(item: MusicPlayCountItem | null) {
  return {
    playCount: item?.playCount ?? null,
    countEvidence: item?.countEvidence ?? "unknown",
    lastPlayedAt: item?.lastPlayedAt ?? null,
    observedAt: nowIso(),
  };
}
type Preview = {
  db: Db;
  integrationId: string;
  fileId: string;
  remoteId: string;
  actor: string;
  expires: number;
  configRevision: string;
  sourceRevision: string;
  existing: MusicPlayCountBindingsTable | null;
};
const previews = new Map<string, Preview>();
export async function previewMusicPlayCountBinding(
  db: Db,
  integrationId: string,
  fileId: string,
  remoteId: string,
  actor: string,
  roots: () => RegisteredRoot[],
  read: MusicPlayCountsRead,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const config = await configuration(db, integrationId),
    local = await source(db, fileId, roots()),
    existing = await binding(db, integrationId, fileId);
  if (!validMusicRemoteId(remoteId))
    throw new AppError(ErrorCode.VALIDATION_FAILED, "Invalid music item identifier", 400);
  let remote: Awaited<ReturnType<MusicPlayCountsRead>>;
  try {
    remote = await read(integrationId, remoteId, signal);
  } catch {
    signal?.throwIfAborted();
    throw new AppError(ErrorCode.CONFLICT, "Music server is currently unavailable", 409);
  }
  signal?.throwIfAborted();
  if (
    (await configuration(db, integrationId)).revision !== config.revision ||
    (await source(db, fileId, roots())).revision !== local.revision ||
    digest(await binding(db, integrationId, fileId)) !== digest(existing)
  )
    changed();
  const occupied = await db
    .selectFrom("music_play_count_bindings")
    .select("file_asset_id")
    .where("integration_id", "=", integrationId)
    .where("remote_item_id", "=", remoteId)
    .where("file_asset_id", "!=", fileId)
    .limit(1)
    .executeTakeFirst();
  const reasonCode = occupied
    ? "remote-item-already-bound"
    : !exactRemote(config, local, remote, remoteId)
      ? "exact-music-count-source-unverified"
      : null;
  let previewToken: string | null = null,
    expiresAt: string | null = null;
  if (!reasonCode) {
    for (const [key, p] of previews) if (p.expires <= Date.now()) previews.delete(key);
    while (previews.size >= 32) previews.delete(previews.keys().next().value!);
    previewToken = randomUUID();
    const expires = Date.now() + 600000;
    expiresAt = new Date(expires).toISOString();
    previews.set(previewToken, {
      db,
      integrationId,
      fileId,
      remoteId,
      actor,
      expires,
      configRevision: config.revision,
      sourceRevision: local.revision,
      existing,
    });
  }
  return {
    integrationId,
    fileAssetId: fileId,
    status: reasonCode ? ("unknown" as const) : ("ready" as const),
    reasonCode,
    previewToken,
    expiresAt,
    existingRevision: existing ? digest(existing) : null,
    connection: { kind: config.kind, name: config.name },
    source: local.owner,
    progress: progress(reasonCode ? null : remote!.item),
  };
}
export async function saveMusicPlayCountBinding(
  db: Db,
  integrationId: string,
  token: string,
  actor: string,
  roots: () => RegisteredRoot[],
  read: MusicPlayCountsRead,
  authorize: (db: Db) => Promise<void>,
  signal?: AbortSignal
) {
  const preview = previews.get(token);
  if (
    !preview ||
    preview.db !== db ||
    preview.integrationId !== integrationId ||
    preview.actor !== actor ||
    preview.expires <= Date.now()
  )
    changed();
  const config = await configuration(db, integrationId),
    local = await source(db, preview.fileId, roots());
  if (config.revision !== preview.configRevision || local.revision !== preview.sourceRevision)
    changed();
  let remote: Awaited<ReturnType<MusicPlayCountsRead>>;
  try {
    remote = await read(integrationId, preview.remoteId, signal);
  } catch {
    signal?.throwIfAborted();
    changed();
  }
  if (!exactRemote(config, local, remote, preview.remoteId)) changed();
  signal?.throwIfAborted();
  try {
    await db.transaction().execute(async (trx) => {
      await authorize(trx);
      signal?.throwIfAborted();
      if (
        preview.expires <= Date.now() ||
        (await configuration(trx, integrationId)).revision !== preview.configRevision ||
        (await source(trx, preview.fileId, roots())).revision !== preview.sourceRevision ||
        digest(await binding(trx, integrationId, preview.fileId)) !== digest(preview.existing)
      )
        changed();
      const now = nowIso(),
        values = {
          remote_item_id: preview.remoteId,
          account_id: config.userId,
          config_revision: preview.configRevision,
          source_revision: preview.sourceRevision,
          updated_at: now,
        };
      if (preview.existing) {
        const old = preview.existing;
        const updated = await trx
          .updateTable("music_play_count_bindings")
          .set(values)
          .where("integration_id", "=", integrationId)
          .where("file_asset_id", "=", preview.fileId)
          .where("remote_item_id", "=", old.remote_item_id)
          .where("account_id", "=", old.account_id)
          .where("config_revision", "=", old.config_revision)
          .where("source_revision", "=", old.source_revision)
          .where("updated_at", "=", old.updated_at)
          .executeTakeFirst();
        if (Number(updated.numUpdatedRows) !== 1) changed();
      } else
        await trx
          .insertInto("music_play_count_bindings")
          .values({
            integration_id: integrationId,
            file_asset_id: preview.fileId,
            created_at: now,
            ...values,
          })
          .execute();
      await authorize(trx);
      signal?.throwIfAborted();
      if (
        (await configuration(trx, integrationId)).revision !== preview.configRevision ||
        (await source(trx, preview.fileId, roots())).revision !== preview.sourceRevision
      )
        changed();
    });
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      [
        "23505",
        "SQLITE_CONSTRAINT_PRIMARYKEY",
        "SQLITE_CONSTRAINT_UNIQUE",
        "SQLITE_CONSTRAINT",
      ].includes(String(error.code))
    )
      changed();
    throw error;
  }
  previews.delete(token);
  return { integrationId, fileAssetId: preview.fileId, bound: true };
}
export async function readMusicPlayCount(
  db: Db,
  integrationId: string,
  fileId: string,
  roots: () => RegisteredRoot[],
  read: MusicPlayCountsRead,
  signal?: AbortSignal,
  capture?: (value:MusicPlayCountRead)=>void
) {
  const empty = (reasonCode: string) => ({
    integrationId,
    fileAssetId: fileId,
    reasonCode,
    source: null,
    progress: progress(null),
  });
  try {
    signal?.throwIfAborted();
    const config = await configuration(db, integrationId),
      local = await source(db, fileId, roots()),
      stored = await binding(db, integrationId, fileId);
    if (!stored) return { ...empty("binding-required"), source: local.owner };
    if (
      stored.account_id !== config.userId ||
      stored.config_revision !== config.revision ||
      stored.source_revision !== local.revision
    )
      return empty("binding-needs-review");
    const remote = await read(integrationId, stored.remote_item_id, signal);
    signal?.throwIfAborted();
    if (
      (await configuration(db, integrationId)).revision !== config.revision ||
      (await source(db, fileId, roots())).revision !== local.revision ||
      digest(await binding(db, integrationId, fileId)) !== digest(stored)
    )
      return empty("binding-needs-review");
    if (!exactRemote(config, local, remote, stored.remote_item_id))
      return empty("exact-music-count-source-unverified");
    capture?.(remote!);
    return {
      integrationId,
      fileAssetId: fileId,
      reasonCode: remote!.item.playCount === null ? "provider-count-unavailable" : null,
      connection: { kind: config.kind, name: config.name },
      source: local.owner,
      progress: progress(remote!.item),
    };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof SourceUnknown) return empty(error.reasonCode);
    return empty("music-count-unavailable");
  }
}
export function musicPlayCountSourceError(error: unknown): never {
  if (error instanceof SourceUnknown)
    throw new AppError(
      ErrorCode.CONFLICT,
      "Current music source is unavailable. Refresh and review the configured library.",
      409
    );
  throw error;
}

export const musicPlayCountRefreshPayload=z.object({version:z.literal(1),integrationId:z.uuid(),scope:musicPlayCountScopeSchema,actorUserId:z.uuid(),configRevision:z.string().regex(/^[a-f0-9]{64}$/),catalogRevision:z.string().regex(/^[a-f0-9]{64}$/),afterTrackId:z.uuid().optional()}).strict();
export function musicCountResourceRef(integrationId:string,scope:MusicPlayCountScope){return `music-counts:${integrationId}:${scope.kind}:${scope.kind==="artist"?scope.artistId:`${scope.albumId}:${scope.editionId}:${scope.representationId??"all"}`}`;}
export async function prepareMusicPlayCountRefresh(db:Db,integrationId:string,scope:MusicPlayCountScope,actorUserId:string){
 const config=await configuration(db,integrationId),catalog=await selectMusicPlayCountCatalog(db,scope);
 return{payload:musicPlayCountRefreshPayload.parse({version:1,integrationId,scope:catalog.scope,actorUserId,configRevision:config.revision,catalogRevision:catalog.revision}),resourceRef:musicCountResourceRef(integrationId,catalog.scope)};
}
async function refreshActor(db:Db,ctx:JobContext,actorUserId:string){
 const job=await db.selectFrom("jobs").select(["type","actor_user_id","status"]).where("id","=",ctx.jobId).executeTakeFirst();
 let query=db.selectFrom("users").select(["id","role","disabled_at"]).where("id","=",actorUserId);if(db.isTransaction&&isPostgresDb(db))query=query.forShare().noWait();const actor=await query.executeTakeFirst();
 if(!job||job.type!=="music.play-counts-refresh"||job.actor_user_id!==actorUserId||job.status!=="running"||!actor||actor.role!=="admin"||actor.disabled_at!==null)throw new AppError(ErrorCode.FORBIDDEN,"Current music refresh authority is unavailable",403);
}
async function selectedEntryCurrent(db:Db,scope:MusicPlayCountScope,entry:MusicCountEntry){
 if(scope.kind==="artist"){
  const defaults=await db.selectFrom("album_editions as e").innerJoin("album_groups as a","a.identity_id","e.album_group_identity_id").select("e.id").where("a.artist_identity_id","=",scope.artistId).where("a.identity_id","=",entry.albumId).where("e.is_default","=",1).limit(2).execute();if(defaults.length!==1||defaults[0]!.id!==entry.editionId)return false;
 }else if(scope.albumId!==entry.albumId||scope.editionId!==entry.editionId)return false;
 const base=scope.kind==="album"&&scope.representationId?[]:await db.selectFrom("track_file_mappings").select("file_asset_id").where("track_id","=",entry.trackId).limit(2).execute();
 let query=db.selectFrom("music_representation_files").select(["file_asset_id","representation_id"]).where("track_id","=",entry.trackId).where("edition_id","=",entry.editionId);if(scope.kind==="album"&&scope.representationId)query=query.where("representation_id","=",scope.representationId);const derived=await query.limit(2).execute();
 return base.length+derived.length===1&&(base[0]?.file_asset_id??derived[0]?.file_asset_id)===entry.fileAssetId&&(derived[0]?.representation_id??null)===entry.representationId;
}
/** Shared genuine-provider observation writer; callers supply their actor/policy/selection fence. */
export async function recordMusicPlayCountObservation(db:Db,ctx:JobContext,integrationId:string,configRevision:string,entry:MusicCountEntry,options:{roots:()=>RegisteredRoot[];read:MusicPlayCountsRead;guard:(trx:Db)=>Promise<void>}){
 if(!ctx.assertActive)changed();const assertActive=ctx.assertActive.bind(ctx);await assertActive();await options.guard(db);ctx.signal.throwIfAborted();if(!entry.fileAssetId)return{recorded:false,known:false};
  const stored=await binding(db,integrationId,entry.fileAssetId);if(!stored)return{recorded:false,known:false};
  const captured:{value:MusicPlayCountRead|null}={value:null};
  const result=await readMusicPlayCount(db,integrationId,entry.fileAssetId,options.roots,options.read,ctx.signal,value=>{captured.value=value;});
  const snapshot=await sourceDatabase(db,entry.fileAssetId,options.roots()).catch(()=>null);
  if(!snapshot)return{recorded:false,known:false};
  let validPhysical=false;
  try{validPhysical=(await source(db,entry.fileAssetId,options.roots())).revision===stored.source_revision;}catch{/* An uncertain source can only record an unknown counter. */}
  const value=captured.value;
  let countValue:number|null=null,lastPlayedAt:string|null=null,kind:MusicPlayCountItem["countEvidence"]="unknown",counterKey:string|null=null;
  if(validPhysical&&result.reasonCode===null&&value!==null&&value.item.playCount!==null){countValue=value.item.playCount;lastPlayedAt=value.item.lastPlayedAt;kind=value.item.countEvidence;counterKey=/^[a-f0-9]{64}$/.test(value.item.counterKey??"")?value.item.counterKey!:null;}
  const known=countValue!==null,evidence=JSON.stringify({version:1,kind,counterKey});
  await db.transaction().execute(async trx=>{
    await assertActive(trx);await options.guard(trx);ctx.signal.throwIfAborted();
    if((await configuration(trx,integrationId)).revision!==configRevision||digest(await binding(trx,integrationId,entry.fileAssetId!))!==digest(stored)||(await sourceDatabase(trx,entry.fileAssetId!,options.roots())).revision!==snapshot.revision)changed();
    const values={binding_revision:digest(stored),source_db_revision:snapshot.revision,play_count:countValue,count_evidence:evidence,last_played_at:lastPlayedAt,observed_at:result.progress.observedAt};
    await trx.insertInto("music_play_count_observations").values({integration_id:integrationId,file_asset_id:entry.fileAssetId!,...values}).onConflict(c=>c.columns(["integration_id","file_asset_id"]).doUpdateSet(values)).execute();
    await options.guard(trx);await assertActive(trx);ctx.signal.throwIfAborted();
    if((await configuration(trx,integrationId)).revision!==configRevision||(await sourceDatabase(trx,entry.fileAssetId!,options.roots())).revision!==snapshot.revision)changed();
  });
 return{recorded:true,known};
}
/** A bounded existing-engine observation chunk. Only the approved cache is changed. */
export async function runMusicPlayCountRefresh(db:Db,ctx:JobContext,options:{roots:()=>RegisteredRoot[];read:MusicPlayCountsRead;authorize:(trx?:Db)=>Promise<void>}){
 const payload=musicPlayCountRefreshPayload.parse(ctx.payload);
 if(typeof ctx.assertActive!=="function")throw new AppError(ErrorCode.CONFLICT,"Current music refresh generation is unavailable",409);
 const assertActive=ctx.assertActive.bind(ctx);
 await assertActive();await options.authorize();await refreshActor(db,ctx,payload.actorUserId);ctx.signal.throwIfAborted();
 const config=await configuration(db,payload.integrationId),catalog=await selectMusicPlayCountCatalog(db,payload.scope);
 if(config.revision!==payload.configRevision||catalog.revision!==payload.catalogRevision)return{held:true,reasonCode:"music-selection-changed",continued:false};
 const position=payload.afterTrackId?catalog.entries.findIndex(entry=>entry.trackId===payload.afterTrackId):-1;if(payload.afterTrackId&&position<0)return{held:true,reasonCode:"music-cursor-changed",continued:false};
 const tail=catalog.entries.slice(position+1),selected=tail.slice(0,10);let recorded=0,unknownCount=0;
 for(const entry of selected){
  await assertActive();await options.authorize();await refreshActor(db,ctx,payload.actorUserId);ctx.signal.throwIfAborted();
  if((await configuration(db,payload.integrationId)).revision!==payload.configRevision)return{held:true,reasonCode:"music-selection-changed",continued:false};
  if(!entry.fileAssetId){unknownCount++;continue;}
  if(!await selectedEntryCurrent(db,payload.scope,entry))return{held:true,reasonCode:"music-selection-changed",continued:false};
  const observation=await recordMusicPlayCountObservation(db,ctx,payload.integrationId,payload.configRevision,entry,{roots:options.roots,read:options.read,guard:async trx=>{await options.authorize(trx);await refreshActor(trx,ctx,payload.actorUserId);if((await configuration(trx,payload.integrationId)).revision!==payload.configRevision||!await selectedEntryCurrent(trx,payload.scope,entry))changed();}});
  if(observation.recorded)recorded++;if(!observation.known)unknownCount++;
 }
 const after=selected[selected.length-1];let continued=false;
 if(after&&selected.length<tail.length){await assertActive();await options.authorize();await refreshActor(db,ctx,payload.actorUserId);if((await configuration(db,payload.integrationId)).revision!==payload.configRevision||(await selectMusicPlayCountCatalog(db,payload.scope)).revision!==payload.catalogRevision)return{held:true,reasonCode:"music-selection-changed",recorded,unknown:unknownCount,continued:false};
  await ctx.enqueueChild("music.play-counts-refresh",{...payload,afterTrackId:after.trackId},{actorUserId:payload.actorUserId,resourceRef:musicCountResourceRef(payload.integrationId,payload.scope),idempotencyKey:`music-counts:${ctx.jobId}:${after.trackId}`});continued=true;
 }
 await ctx.setProgress(position+1+selected.length,catalog.entries.length,"tracks","observing-counts");
 return{recorded,unknown:unknownCount,continued,scopeIncomplete:catalog.incomplete,complete:!continued&&!catalog.incomplete};
}

export async function projectMusicPlayCountCoverage(db:Db,integrationId:string,scope:MusicPlayCountScope,roots:()=>RegisteredRoot[],page:{offset?:number;limit?:number}={}){
 const config=await configuration(db,integrationId),catalog=await selectMusicPlayCountCatalog(db,scope),selectedRoots=roots(),rootRevision=digest(selectedRoots);
 const {rows}=await projectMusicPlayCountObservations(db,integrationId,config,catalog.entries,roots,selectedRoots);
 const known=rows.filter(row=>row.playCount!==null),complete=rows.length>0&&!catalog.incomplete&&!catalog.unresolvedAlbums.length&&known.length===rows.length,sum=known.reduce((total,row)=>total+row.playCount!,0),totalPlayCount=complete&&Number.isSafeInteger(sum)?sum:null;
 const publicRow=(row:typeof rows[number])=>{const{counterKey:_key,representationId:_rep,...safe}=row;return safe;};
 const albums=catalog.albums.map(album=>{const tracks=rows.filter(row=>row.albumId===album.albumId),current=tracks.filter(row=>row.playCount!==null),completeAlbum=tracks.length>0&&current.length===tracks.length&&!catalog.incomplete&&!catalog.unresolvedAlbums.includes(album.albumId),value=current.reduce((n,row)=>n+row.playCount!,0),total=completeAlbum&&Number.isSafeInteger(value)?value:null;return{...album,totalTracks:tracks.length,knownTracks:current.length,totalPlayCount:total,neverPlayed:total===null?null:total===0};});
 const dates=known.flatMap(row=>row.observedAt?[row.observedAt]:[]).sort(),offset=page.offset??0,limit=page.limit??100;
 if((await configuration(db,integrationId)).revision!==config.revision||(await selectMusicPlayCountCatalog(db,scope)).revision!==catalog.revision||digest(roots())!==rootRevision)changed();
 const active=await db.selectFrom("jobs").select("id").where("type","=","music.play-counts-refresh").where("resource_ref","=",musicCountResourceRef(integrationId,scope)).where("status","in",["queued","running"]).limit(1).executeTakeFirst();
 return{integrationId,scope:catalog.scope,coverage:{totalTracks:rows.length,knownTracks:known.length,unknownTracks:rows.length-known.length,unresolvedAlbums:catalog.unresolvedAlbums.length,incomplete:catalog.incomplete,complete},observedAtRange:{oldest:dates[0]??null,newest:dates[dates.length-1]??null},totalPlayCount,neverPlayed:totalPlayCount===null?null:totalPlayCount===0,neverPlayedTracks:known.filter(row=>row.playCount===0).slice(0,25).map(publicRow),mostPlayedTracks:[...known].filter(row=>row.playCount!>0).sort((a,b)=>b.playCount!-a.playCount!||a.trackId.localeCompare(b.trackId)).slice(0,25).map(publicRow),rankingComplete:complete,tracks:{items:rows.slice(offset,offset+limit).map(publicRow),offset,limit,total:rows.length},albums:{items:albums.slice(0,50),total:albums.length,incomplete:albums.length>50},refreshing:!!active};
}

/** Poll this small status while chunks run; fetch full catalog coverage once at the boundary. */
export async function musicPlayCountRefreshStatus(db:Db,integrationId:string,scope:MusicPlayCountScope){
 const row=await db.selectFrom("jobs").select(["id","status"]).where("type","=","music.play-counts-refresh").where("resource_ref","=",musicCountResourceRef(integrationId,scope)).orderBy("queued_at","desc").orderBy("id","desc").limit(1).executeTakeFirst();
 const active=await db.selectFrom("jobs").select(["id","status"]).where("type","=","music.play-counts-refresh").where("resource_ref","=",musicCountResourceRef(integrationId,scope)).where("status","in",["queued","running"]).orderBy("queued_at","desc").limit(1).executeTakeFirst();
 return{refreshing:!!active,jobId:active?.id??row?.id??null,status:active?.status??row?.status??null};
}

/** Server-owned playlist admission; never exposed as a browser path or replacement authority. */
export async function proveMusicPlayCountSource(db:Db,integrationId:string,fileId:string,roots:()=>RegisteredRoot[]){
 const config=await configuration(db,integrationId),stored=await binding(db,integrationId,fileId),local=await source(db,fileId,roots());
 if(!stored||stored.config_revision!==config.revision||stored.account_id!==config.userId||stored.source_revision!==local.revision)unknown("binding-needs-review");
 if(!local.file.path)unknown("source-identity-changed");
 const serverPath=toServerPath(local.file.path,config.mappings);if(!serverPath)unknown("exact-music-count-source-unverified");
 return{config,stored,local,serverPath,bindingRevision:digest(stored),databaseRevision:local.databaseRevision};
}

export {configuration as musicPlayCountConfiguration};
