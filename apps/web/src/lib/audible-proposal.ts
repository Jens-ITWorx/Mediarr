import { z } from "zod";
import type { ChapterTitleBaseline } from "./audiobook-chapter-titles.js";
const hash = z.string().regex(/^[a-f0-9]{64}$/), uuid = z.uuid();
const text = z.string().max(512).regex(/^[^\u0000-\u001f\u007f-\u009f]*$/);
const ownPreview = z.string().regex(/^\/api\/v1\/artwork\/search\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
const proposalSchema = z.object({ editionId: uuid, representationId: uuid, asin: z.string().regex(/^[A-Z0-9]{10}$/), status: z.enum(["ready", "needs_review", "current"]), previewToken: uuid.nullable(), expiresAt: z.iso.datetime().nullable(), proposed: z.object({ title: text.min(1), subtitle: text.nullable(), narrator: text.nullable(), coverAvailable: z.boolean(), coverUrl: ownPreview.nullable(), chapters: z.array(z.object({ title: text.min(1), startSeconds: z.number().finite().nonnegative(), endSeconds: z.number().finite().positive() })).max(2000).nullable() }).nullable(), chapterChanges: z.array(z.object({ idx: z.number().int().min(0).max(1999), from: z.string().max(4096), title: text.min(1), partNumber: z.number().int().min(1).safe(), discNumber: z.number().int().min(1).safe().nullable() })).max(2000), narratorChanged: z.boolean(), coverChanged: z.boolean(), coverLocked: z.boolean(), reasonCodes: z.array(z.string().min(1).max(200)).max(100), chapterReasonCodes: z.array(z.string().min(1).max(200)).max(100), expectedChapterRevision: hash, expectedIdentityRevision: hash });
export type AudibleProposal = z.infer<typeof proposalSchema>;
export type AudibleReview = Omit<AudibleProposal, "previewToken">;
export type AudibleSelection = { narrator: boolean; chapters: boolean; cover: boolean; replaceLockedCover: boolean };
export const validAudibleAsin = (value: string): boolean => /^[A-Z0-9]{10}$/.test(value);
export function readAudibleProposal(input: unknown, editionId: string, representationId: string, asin: string, baseline: readonly ChapterTitleBaseline[], now = Date.now()): AudibleProposal | null {
  const parsed = proposalSchema.safeParse(input); if (!parsed.success) return null; const p = parsed.data;
  if (p.editionId !== editionId || p.representationId !== representationId || p.asin !== asin || new Set(p.chapterChanges.map(change => change.idx)).size !== p.chapterChanges.length || p.narratorChanged && !p.proposed?.narrator || p.coverChanged && (!p.proposed?.coverAvailable || !p.proposed.coverUrl)) return null;
  if (p.proposed && p.proposed.coverAvailable !== (p.proposed.coverUrl !== null)) return null;
  const chapters = p.proposed?.chapters;
  if (chapters && chapters.some((chapter, index) => chapter.endSeconds <= chapter.startSeconds || index === 0 && chapter.startSeconds !== 0 || index > 0 && Math.abs(chapter.startSeconds - chapters[index - 1]!.endSeconds) > 0.001)) return null;
  if (p.chapterChanges.length) {
    if (!chapters || chapters.length !== baseline.length || p.chapterReasonCodes.length) return null;
    const current = new Map(baseline.map(chapter => [chapter.idx, chapter]));
    if (chapters.some((chapter, index) => { const old = current.get(index); return !old || Math.abs(chapter.startSeconds - old.startSeconds) > 0.001 || old.endSeconds === null || Math.abs(chapter.endSeconds - old.endSeconds) > 0.001; })) return null;
    if (p.chapterChanges.some(change => { const from = current.get(change.idx), to = chapters[change.idx]; return !from || !to || change.from !== from.title || change.title === change.from || change.title !== to.title || Math.abs(to.startSeconds - from.startSeconds) > 0.001 || from.endSeconds === null || Math.abs(to.endSeconds - from.endSeconds) > 0.001; })) return null;
  }
  const differences = p.narratorChanged || p.coverChanged || p.chapterChanges.length > 0;
  if (p.status === "ready") return p.reasonCodes.length === 0 && differences && p.previewToken !== null && p.expiresAt !== null && Date.parse(p.expiresAt) > now && Date.parse(p.expiresAt) <= now + 605_000 ? p : null;
  if (p.previewToken !== null || p.expiresAt !== null || p.status === "current" && (differences || p.reasonCodes.length || p.chapterReasonCodes.length) || p.status === "needs_review" && p.reasonCodes.length === 0 && p.chapterReasonCodes.length === 0) return null;
  return p;
}
export function audibleSelectionPayload(review: AudibleReview, selection: AudibleSelection) {
  if (review.status !== "ready" || !selection.narrator && !selection.chapters && !selection.cover || selection.narrator && !review.narratorChanged || selection.chapters && review.chapterChanges.length === 0 || selection.cover && (!review.coverChanged || !review.proposed?.coverUrl || review.coverLocked && !selection.replaceLockedCover) || selection.replaceLockedCover && (!selection.cover || !review.coverLocked)) return null;
  return { applyNarrator: selection.narrator, applyChapterTitles: selection.chapters, applyCover: selection.cover, replaceLockedCover: selection.cover && review.coverLocked && selection.replaceLockedCover };
}
export type AudibleSave = { editionId: string; narratorApplied: boolean; chapterTitlesApplied: boolean; coverApplied: boolean; coverUrl: string | null };
export function isAudibleSave(input: unknown, editionId: string, selected: NonNullable<ReturnType<typeof audibleSelectionPayload>>): input is AudibleSave {
  const parsed = z.object({ editionId: uuid, narratorApplied: z.boolean(), chapterTitlesApplied: z.boolean(), coverApplied: z.boolean(), coverUrl: z.string().max(512).nullable() }).safeParse(input); if (!parsed.success) return false; const saved = parsed.data;
  return saved.editionId === editionId && saved.narratorApplied === selected.applyNarrator && saved.chapterTitlesApplied === selected.applyChapterTitles && saved.coverApplied === selected.applyCover && (selected.applyCover ? saved.coverUrl !== null && saved.coverUrl.startsWith(`/api/v1/artwork/poster/${encodeURIComponent(editionId)}?v=`) && /^[a-f0-9]{64}$/.test(saved.coverUrl.split("?v=")[1] ?? "") : saved.coverUrl === null);
}
