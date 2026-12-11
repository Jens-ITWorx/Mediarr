import { z } from "zod";
const title = z.string().max(4096).regex(/^[^\u0000-\u001f\u007f-\u009f]*$/);
const schema = z.object({ editionId: z.uuid(), representationId: z.uuid(), expectedRevision: z.string().regex(/^[a-f0-9]{64}$/), status: z.enum(["ready", "current", "needs_review", "needs_analysis"]), previewToken: z.uuid().nullable(), expiresAt: z.iso.datetime().nullable(), changes: z.array(z.object({ idx: z.number().int().min(0).max(1999), from: title, title: title.max(512).refine(value => value.trim().length > 0), partNumber: z.number().int().min(1).safe(), discNumber: z.number().int().min(1).safe().nullable() })).max(2000), reasonCodes: z.array(z.string().min(1).max(200)).max(100) });
export type ChapterTitleProposal = z.infer<typeof schema>;
export type ChapterTitleBaseline = { idx: number; title: string; startSeconds: number; endSeconds: number | null };
export function readChapterTitleProposal(value: unknown, editionId: string, representationId: string, now = Date.now()) {
  const parsed = schema.safeParse(value); if (!parsed.success) return null;
  const proposal = parsed.data;
  if (proposal.editionId !== editionId || proposal.representationId !== representationId || new Set(proposal.changes.map(change => change.idx)).size !== proposal.changes.length || proposal.changes.some(change => change.from === change.title)) return null;
  if (proposal.status === "ready") return proposal.changes.length > 0 && proposal.reasonCodes.length === 0 && proposal.previewToken !== null && proposal.expiresAt !== null && Date.parse(proposal.expiresAt) > now && Date.parse(proposal.expiresAt) <= now + 605_000 ? proposal : null;
  if (proposal.previewToken !== null || proposal.expiresAt !== null || proposal.status === "current" && (proposal.changes.length !== 0 || proposal.reasonCodes.length !== 0) || proposal.status !== "current" && proposal.reasonCodes.length === 0) return null;
  return proposal;
}
const savedSchema = z.object({ editionId: z.uuid(), revision: z.string().regex(/^[a-f0-9]{64}$/), locked: z.literal(true), chapters: z.array(z.object({ idx: z.number().int().nonnegative().safe(), title, startSeconds: z.number().finite().nonnegative(), endSeconds: z.number().finite().nonnegative().nullable(), locked: z.boolean() })).max(10000) });
export type ChapterTitleSave = z.infer<typeof savedSchema>;
export function isChapterTitleSave(value: unknown, proposal: Omit<ChapterTitleProposal, "previewToken">, baseline: readonly ChapterTitleBaseline[]): value is ChapterTitleSave {
  const parsed = savedSchema.safeParse(value); if (!parsed.success) return false;
  const saved = parsed.data;
  if (saved.editionId !== proposal.editionId || saved.chapters.length !== baseline.length || new Set(saved.chapters.map(chapter => chapter.idx)).size !== saved.chapters.length) return false;
  const oldById = new Map(baseline.map(chapter => [chapter.idx, chapter])), changes = new Map(proposal.changes.map(change => [change.idx, change]));
  return saved.chapters.every(chapter => { const old = oldById.get(chapter.idx), change = changes.get(chapter.idx); return old !== undefined && chapter.startSeconds === old.startSeconds && chapter.endSeconds === old.endSeconds && chapter.title === (change?.title ?? old.title) && (!change || chapter.locked); });
}
