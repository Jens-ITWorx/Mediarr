import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { getAudiobookChapterMetadata, saveAudiobookChapterMetadata, validateChapters, type ChapterInput } from "@mediarr/audiobooks";
import { containPath, isWithin, realPathAllowingMissing, type RegisteredRoot } from "@mediarr/storage";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function changed(): never { throw new AppError(ErrorCode.CONFLICT, "Chapter title source, timeline or edition changed. Refresh and review again.", 409); }
const sourceSchema = z.object({ deviceId: z.string().regex(/^\d+$/), inode: z.string().regex(/^\d+$/), sizeBytes: z.number().int().nonnegative(), mtimeNs: z.string().regex(/^\d+$/), ctimeNs: z.string().regex(/^\d+$/) });
const embeddedSchema = z.object({ version: z.literal(1), title: z.string().max(512).nullable(), chapters: z.array(z.object({ idx: z.number().int().nonnegative(), title: z.string().max(512).nullable(), startSeconds: z.number().finite().nonnegative(), endSeconds: z.number().finite().nonnegative().nullable() }).strict()).max(2000) }).strict();
export const isGenericAudiobookChapterTitle = (title: string) => /^\s*(?:(?:track|chapter|hoofdstuk|part|deel)[\s_.:-]*\d+|\d+)\s*$/iu.test(title);
type Candidate = { idx: number; title: string | null; startSeconds: number; endSeconds: number | null; partNumber: number; discNumber: number | null };
export function compareAudiobookChapterTitles(current: ChapterInput[], candidates: Candidate[]) {
  const reasons: string[] = [];
  if (!current.length || current.length > 2000 || current.length !== candidates.length || validateChapters(current).length || validateChapters(candidates.map(candidate => ({ ...candidate, title: candidate.title ?? "unknown" }))).length || current.some((chapter,index) => chapter.idx !== index || candidates[index]?.idx !== chapter.idx || Math.abs(candidates[index]!.startSeconds-chapter.startSeconds) > 0.001 || (chapter.endSeconds ?? null) === null || candidates[index]!.endSeconds === null || Math.abs(candidates[index]!.endSeconds!-chapter.endSeconds!) > 0.001)) reasons.push("timeline-does-not-match");
  const changes: { idx: number; from: string; title: string; partNumber: number; discNumber: number | null }[] = [];
  if (!reasons.length) for (const [index, chapter] of current.entries()) {
    if (!isGenericAudiobookChapterTitle(chapter.title)) continue;
    const candidate = candidates[index]!;
    if (!candidate.title?.trim() || /[\u0000-\u001f\u007f-\u009f]/.test(candidate.title) || isGenericAudiobookChapterTitle(candidate.title)) { reasons.push("real-source-title-unavailable"); continue; }
    changes.push({ idx: chapter.idx, from: chapter.title, title: candidate.title, partNumber: candidate.partNumber, discNumber: candidate.discNumber });
  }
  const titles = new Map(changes.map(change => [change.idx,change.title]));
  return { changes, reasonCodes: [...new Set(reasons)], chapters: current.map(chapter => ({ ...chapter, title: titles.get(chapter.idx) ?? chapter.title })) };
}
const bounded = (db: Db, column: string, limit: number) => {
  const ref = sql.ref(column), bytes = isPostgresDb(db) ? sql`octet_length(${ref})` : sql`length(cast(${ref} as blob))`;
  return sql<string | null>`case when ${bytes} <= ${limit} then ${ref} else null end`;
};
export async function audiobookChapterSourceSnapshot(db: Db, editionId: string, representationId: string, roots: RegisteredRoot[], physicalOnly = false) {
  const edition = await db.selectFrom("audiobook_editions").select(["identity_id", "work_identity_id", "total_duration_seconds"]).where("identity_id", "=", editionId).executeTakeFirst();
  if (!edition) throw new AppError(ErrorCode.NOT_FOUND, "Audiobook edition not found", 404);
  const rep = await db.selectFrom("audiobook_representations").select(["id","edition_identity_id","kind","status","part_count","total_duration_seconds","source","container","quality"]).where("id", "=", representationId).where("edition_identity_id", "=", editionId).executeTakeFirst();
  if (!rep) throw new AppError(ErrorCode.NOT_FOUND, "Audiobook representation not found", 404);
  const parts = await db.selectFrom("audiobook_parts as p").leftJoin("file_assets as f", "f.id", "p.file_asset_id").select(["p.id", "p.disc_number", "p.part_number", "p.status", "p.duration_seconds", "f.id as fileId", "f.device_id", "f.inode", "f.size_bytes", "f.mtime", "f.missing_since", "f.post_processing_until", bounded(db,"f.path",8192).as("path"), bounded(db,"f.media_info",65536).as("mediaInfo")]).where("p.representation_id", "=", rep.id).orderBy(sql`coalesce(p.disc_number, 1)`).orderBy("p.part_number").orderBy("p.id").limit(101).execute();
  const reasonCodes: string[] = [], candidates: Candidate[] = [], proofs: unknown[] = [];
  if (rep.status !== "filled" || !["single-file","multi-file"].includes(rep.kind) || rep.kind === "single-file" && parts.length !== 1 || !parts.length || parts.length > 100 || parts.length !== rep.part_count || parts.some(part => !Number.isSafeInteger(part.part_number) || part.part_number < 1 || part.disc_number !== null && (!Number.isSafeInteger(part.disc_number) || part.disc_number < 1)) || new Set(parts.map(part => `${part.disc_number ?? 1}:${part.part_number}`)).size !== parts.length || edition.total_duration_seconds === null || !Number.isFinite(edition.total_duration_seconds) || edition.total_duration_seconds <= 0) reasonCodes.push("representation-needs-review");
  let offset = 0, metadataBytes = 0;
  const partNames: string[] = [];
  for (const part of parts.slice(0,100)) {
    if (!part.fileId || !part.path || part.status !== "present" || part.missing_since !== null || part.post_processing_until && (!Number.isFinite(Date.parse(part.post_processing_until)) || Date.parse(part.post_processing_until) > Date.now()) || !part.mediaInfo || part.duration_seconds === null || !Number.isFinite(part.duration_seconds) || part.duration_seconds <= 0) { reasonCodes.push("current-analysis-required"); continue; }
    metadataBytes += Buffer.byteLength(part.mediaInfo);
    if (metadataBytes > 2*1024*1024) { reasonCodes.push("inspection-budget"); break; }
    let info: Record<string, unknown>;
    try { const parsed: unknown = JSON.parse(part.mediaInfo); if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(); info = parsed as Record<string,unknown>; } catch { reasonCodes.push("current-analysis-required"); continue; }
    if (!physicalOnly && info.embeddedAudioMetadataStatus === "unsupported") { reasonCodes.push("source-metadata-unsupported"); continue; }
    const embedded = embeddedSchema.safeParse(info.embeddedAudioMetadata), source = sourceSchema.safeParse(info.sourceIdentity);
    if ((!physicalOnly && !embedded.success) || !source.success || typeof info.durationSeconds !== "number" || !Number.isFinite(info.durationSeconds) || Math.abs(info.durationSeconds-part.duration_seconds) > 0.001 || source.data.deviceId !== part.device_id || source.data.inode !== part.inode || source.data.sizeBytes !== Number(part.size_bytes)) { reasonCodes.push("current-analysis-required"); continue; }
    const claims = await db.selectFrom("ownership_claims as c").innerJoin("physical_files as f", "f.id", "c.physical_file_id").select(["c.owner_kind", "c.owner_ref", "c.path", "f.device_id", "f.inode", "f.size_bytes"]).where("c.active", "=", 1).where(eb => eb.or([eb("c.owner_ref","=",part.fileId!),eb.and([eb("f.device_id","=",source.data.deviceId),eb("f.inode","=",source.data.inode)])])).limit(2).execute();
    if (claims.length !== 1 || claims[0]!.owner_kind !== "library" || claims[0]!.owner_ref !== part.fileId || claims[0]!.path !== part.path || claims[0]!.device_id !== source.data.deviceId || claims[0]!.inode !== source.data.inode || Number(claims[0]!.size_bytes) !== source.data.sizeBytes) { reasonCodes.push("source-ownership-unverified"); continue; }
    try {
      const contained = await containPath(part.path, roots.filter(root => root.kind === "library" && root.domain === "audiobook"));
      for (const root of roots.filter(root => root.domain === "adult")) if (isWithin(await realPathAllowingMissing(root.path),contained.realPath)) throw new Error();
      const stat = await lstat(part.path,{bigint:true});
      if (!stat.isFile() || stat.isSymbolicLink() || String(stat.dev) !== source.data.deviceId || String(stat.ino) !== source.data.inode || Number(stat.size) !== source.data.sizeBytes || String(stat.mtimeNs) !== source.data.mtimeNs || String(stat.ctimeNs) !== source.data.ctimeNs || new Date(Number(stat.mtimeMs)).toISOString() !== part.mtime) throw new Error();
    } catch { reasonCodes.push("source-identity-changed"); continue; }
    const duration = part.duration_seconds;
    if (physicalOnly) {
      candidates.push({ idx:candidates.length,title:null,startSeconds:offset,endSeconds:offset+duration,partNumber:part.part_number,discNumber:part.disc_number });
    } else if (embedded.success && embedded.data.chapters.length) {
      if (embedded.data.chapters.some((chapter,index) => chapter.idx !== index || chapter.endSeconds === null || chapter.endSeconds > duration+0.001) || validateChapters(embedded.data.chapters.map(chapter => ({ ...chapter,title:chapter.title ?? "unknown" })), duration).length) { reasonCodes.push("source-timeline-invalid"); continue; }
      for (const chapter of embedded.data.chapters) candidates.push({ idx:candidates.length,title:chapter.title,startSeconds:offset+chapter.startSeconds,endSeconds:chapter.endSeconds === null ? null : offset+chapter.endSeconds,partNumber:part.part_number,discNumber:part.disc_number });
    } else {
      // A whole-book container title is not a chapter title. Only actual multipart track titles
      // may describe the one whole-part interval already present in the canonical timeline.
      if (rep.kind !== "multi-file" || parts.length < 2) { reasonCodes.push("source-chapter-titles-unavailable"); continue; }
      if (!embedded.success) { reasonCodes.push("current-analysis-required"); continue; }
      if (embedded.data.title) partNames.push(embedded.data.title);
      candidates.push({ idx:candidates.length,title:embedded.data.title,startSeconds:offset,endSeconds:offset+duration,partNumber:part.part_number,discNumber:part.disc_number });
    }
    proofs.push({ ...part, mediaInfo:digest(part.mediaInfo), claims, source:source.data });
    offset += duration;
  }
  if (partNames.length > 1 && new Set(partNames).size !== partNames.length) reasonCodes.push("repeated-part-titles-need-review");
  if (candidates.length > 2000 || Math.abs(offset-(edition.total_duration_seconds ?? -1)) > 0.001 || rep.total_duration_seconds === null || Math.abs(offset-rep.total_duration_seconds) > 0.001) reasonCodes.push("source-timeline-invalid");
  return { candidates, reasonCodes:[...new Set(reasonCodes)], materialRevision:digest({edition,rep,parts:proofs,roots}) };
}
type Preview = { editionId:string; representationId:string; actorScope:string; expectedRevision:string; materialRevision:string; chapters:ChapterInput[]; expires:number };
const previews = new Map<string,Preview>();
export async function previewAudiobookChapterTitles(db:Db, editionId:string, representationId:string, actorScope:string, roots:()=>RegisteredRoot[]) {
  const selectedRoots=roots(), rootRevision=digest(selectedRoots);
  const current = await getAudiobookChapterMetadata(db,editionId), source = await audiobookChapterSourceSnapshot(db,editionId,representationId,selectedRoots);
  const proposal = compareAudiobookChapterTitles(current.chapters,source.candidates);
  const reasonCodes = [...new Set([...source.reasonCodes,...proposal.reasonCodes])];
  if ((await getAudiobookChapterMetadata(db,editionId)).revision !== current.revision || digest(roots()) !== rootRevision) changed();
  const status = reasonCodes.length ? reasonCodes.includes("current-analysis-required") ? "needs_analysis" as const : "needs_review" as const : proposal.changes.length ? "ready" as const : "current" as const;
  let previewToken:string|null = null, expiresAt:string|null = null;
  if (status === "ready") {
    for (const [key, preview] of previews) if (preview.expires <= Date.now()) previews.delete(key);
    if (previews.size >= 16) previews.delete(previews.keys().next().value!);
    previewToken=randomUUID(); const expires=Date.now()+600000; expiresAt=new Date(expires).toISOString();
    previews.set(previewToken,{editionId,representationId,actorScope,expectedRevision:current.revision,materialRevision:source.materialRevision,chapters:proposal.chapters,expires});
  }
  return {editionId,representationId,expectedRevision:current.revision,status,previewToken,expiresAt,changes:proposal.changes,reasonCodes};
}
export async function saveAudiobookChapterTitles(db:Db,editionId:string,input:{expectedRevision:string;previewToken:string},actorScope:string,roots:()=>RegisteredRoot[],authorize:(db:Db)=>Promise<void>) {
  const preview=previews.get(input.previewToken);
  if(!preview || preview.editionId!==editionId || preview.actorScope!==actorScope || preview.expires<=Date.now() || preview.expectedRevision!==input.expectedRevision) changed();
  const result=await saveAudiobookChapterMetadata(db,editionId,input.expectedRevision,preview.chapters,authorize,async trx=>{
    if(preview.expires<=Date.now()) changed();
    const source=await audiobookChapterSourceSnapshot(trx,editionId,preview.representationId,roots());
    if(source.reasonCodes.length || source.materialRevision!==preview.materialRevision) changed();
  });
  previews.delete(input.previewToken); return result;
}
