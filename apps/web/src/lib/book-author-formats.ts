import { authorFormatAckSchema, authorFormatReviewSchema, type AuthorFormatReview, type AuthorFormatSelection } from "@mediarr/contracts/requests/book-author-formats";
export function bookAuthorReviewPath(authorId: string, formats: AuthorFormatSelection, page?: { after: string; expectedRevision: string }) {
  const query = new URLSearchParams({ formats: [...formats].sort().join(",") });
  if (page) { query.set("after", page.after); query.set("expectedRevision", page.expectedRevision); }
  return `/books/authors/${encodeURIComponent(authorId)}/formats/review?${query}`;
}
export function parseBookAuthorReview(value: unknown, authorId: string, formats: AuthorFormatSelection, after?: string): AuthorFormatReview | null {
  const parsed = authorFormatReviewSchema.safeParse(value); if (!parsed.success) return null;
  const result = parsed.data;
  if (result.author.id !== authorId || JSON.stringify([...result.formats].sort()) !== JSON.stringify([...formats].sort())) return null;
  if (result.counts.changedWorks > result.counts.works || result.works.length > result.counts.works || new Set(result.works.map(work => work.id)).size !== result.works.length) return null;
  if (result.works.some((work, index) => index > 0 && result.works[index - 1]!.id >= work.id)) return null;
  if (result.nextAfter !== null && (result.works.length !== 50 || result.nextAfter !== result.works.at(-1)?.id)) return null;
  if (!after && result.works.length !== Math.min(50, result.counts.works)) return null;
  const visible = { works: result.works.length, changedWorks: 0, addedTargets: 0, updatedTargets: 0, removedTargets: 0, unchangedTargets: 0 };
  for (const work of result.works) {
    if (after && work.id <= after) return null;
    const key = (target: { format: string; editionId: string | null }) => JSON.stringify([target.format, target.editionId]);
    if (new Set(work.before.map(key)).size !== work.before.length || new Set(work.after.map(key)).size !== work.after.length || new Set(work.before.map(target => target.id)).size !== work.before.length) return null;
    const retained = new Set<string>(); let added = 0, updated = 0;
    for (const target of work.after) {
      if (!result.formats.includes(target.format) || target.requirement !== "required" || !target.monitored) return null;
      if (target.id === null) {
        if (target.editionId !== null || target.qualityProfileId !== null || work.before.some(old => old.format === target.format)) return null;
        added++;
      } else {
        const old = work.before.find(old => old.id === target.id);
        if (!old || old.format !== target.format || old.editionId !== target.editionId || old.qualityProfileId !== target.qualityProfileId || retained.has(target.id)) return null;
        retained.add(target.id); if (old.requirement !== target.requirement || old.monitored !== target.monitored) updated++;
      }
    }
    if (result.formats.some(format => !work.after.some(target => target.format === format))) return null;
    if (work.before.some(old => result.formats.includes(old.format) && !retained.has(old.id))) return null;
    const removed = work.before.length - retained.size, changed = added + updated + removed > 0;
    if (work.changed !== changed) return null;
    visible.changedWorks += Number(changed); visible.addedTargets += added; visible.updatedTargets += updated; visible.removedTargets += removed; visible.unchangedTargets += retained.size - updated;
  }
  for (const key of Object.keys(visible) as (keyof typeof visible)[]) {
    if (visible[key] > result.counts[key]) return null;
    if (!after && result.counts.works === result.works.length && visible[key] !== result.counts[key]) return null;
  }
  return result;
}
export function isBookAuthorAck(value: unknown, review: AuthorFormatReview): boolean {
  const result = authorFormatAckSchema.safeParse(value);
  return result.success && result.data.authorId === review.author.id && result.data.reviewedRevision === review.revision &&
    (Object.keys(review.counts) as (keyof AuthorFormatReview["counts"])[]).every(key => result.data.counts[key] === review.counts[key]);
}

export type AuthorFormatFlow = { operationId: string; stage: "preflight" | "issued" | "uncertain" | "saved"; revision: string; formats: AuthorFormatSelection; counts: AuthorFormatReview["counts"] };
/** Synchronous cache claim prevents two handlers from starting separate preflights. */
export function claimAuthorFormatFlow(current: AuthorFormatFlow | null | undefined, operationId: string, review: AuthorFormatReview): AuthorFormatFlow | null {
  if (current) return null;
  return { operationId, stage: "preflight", revision: review.revision, formats: [...review.formats], counts: { ...review.counts } };
}
/** A late completion only settles its own extant operation; undefined means the scope was purged. */
export function settleAuthorFormatFlow(current: AuthorFormatFlow | null | undefined, operationId: string, stage: AuthorFormatFlow["stage"] | null): AuthorFormatFlow | null | undefined {
  if (!current || current.operationId !== operationId) return current;
  return stage === null ? null : { ...current, stage };
}
