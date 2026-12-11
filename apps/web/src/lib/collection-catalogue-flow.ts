import { collectionCatalogueSearchSchema, collectionCatalogueCreateSchema, collectionCatalogueCreateReceiptSchema, collectionMembersReviewSchema, collectionMemberApplySchema, collectionMemberReceiptSchema, type CollectionMembersReview, type CollectionPartReview, type CollectionMemberReceipt } from "@mediarr/contracts";
import { t } from "../i18n/messages.js";

const fail = (): never => { throw new Error(t("collectionCatalogue.invalidEvidence")); };
const localArtwork = (value: string | null): boolean => value === null || /^\/api\/v1\/artwork\/[A-Za-z0-9_/?=&.%+-]+$/.test(value) && !/[\\\u0000-\u0020\u007f]/.test(value);

export function readCollectionSearch(value: unknown, query: string) {
  const parsed = collectionCatalogueSearchSchema.safeParse(value);
  if (!parsed.success || parsed.data.q !== query || parsed.data.results.some(row => !localArtwork(row.posterUrl))) return fail();
  return parsed.data;
}

export function collectionCreateRequest(choice: ReturnType<typeof readCollectionSearch>["results"][number], operationId: string) {
  if (choice.dataState !== "known" || choice.revision === null || choice.filmCount === null) return fail();
  return collectionCatalogueCreateSchema.parse({ tmdbId: choice.tmdbId, expectedCatalogueRevision: choice.revision, operationId });
}
export function readCollectionCreateReceipt(value: unknown, request: ReturnType<typeof collectionCreateRequest>) {
  const parsed = collectionCatalogueCreateReceiptSchema.safeParse(value);
  if (!parsed.success || parsed.data.tmdbId !== request.tmdbId || parsed.data.operationId !== request.operationId || parsed.data.reviewedCatalogueRevision !== request.expectedCatalogueRevision) return fail();
  return parsed.data;
}

export function readCollectionMembers(value: unknown, target: { id: string; providerId: string }, offset: number): CollectionMembersReview {
  const parsed = collectionMembersReviewSchema.safeParse(value);
  if (!parsed.success || parsed.data.collectionId !== target.id || parsed.data.providerId !== target.providerId || parsed.data.offset !== offset) return fail();
  for (const item of parsed.data.items) {
    if (!localArtwork(item.posterUrl)) return fail();
    if (item.state === "not_registered" && (item.movieId !== null || item.monitored !== null || item.hasRecordedFile !== null)) return fail();
    if (item.state !== "unknown" && item.state !== "not_registered" && (!item.movieId || item.monitored === null || item.hasRecordedFile === null)) return fail();
    if (item.state === "registered_unmonitored" && (item.monitored !== false || item.hasRecordedFile !== false)) return fail();
    if (item.state === "registered_monitored_no_recorded_file" && (item.monitored !== true || item.hasRecordedFile !== false)) return fail();
    if (item.state === "registered_with_recorded_file" && item.hasRecordedFile !== true) return fail();
  }
  return parsed.data;
}

export function collectionPartAction(item: CollectionPartReview): "add" | "follow" | null {
  return item.state === "not_registered" ? "add" : item.state === "registered_unmonitored" && item.setup === "usable" ? "follow" : null;
}

export type CollectionMemberSetup = NonNullable<ReturnType<typeof collectionMemberApplySchema.parse>["setup"]>;
export function collectionMemberRequest(page: CollectionMembersReview, item: CollectionPartReview, setup: CollectionMemberSetup | null, operationId: string, collectionRevision = page.collectionRevision) {
  if (!page.items.some(row => row.tmdbId === item.tmdbId && row.revision === item.revision) || !collectionPartAction(item)) return fail();
  if (collectionPartAction(item) === "add" && setup === null) return fail();
  return collectionMemberApplySchema.parse({ tmdbId: item.tmdbId, expectedCollectionRevision: collectionRevision, expectedPartRevision: item.revision, operationId, ...(collectionPartAction(item) === "add" ? { setup } : {}) });
}

export function readCollectionMemberReceipt(value: unknown, collectionId: string, item: CollectionPartReview, request: ReturnType<typeof collectionMemberRequest>): CollectionMemberReceipt {
  const parsed = collectionMemberReceiptSchema.safeParse(value), action = collectionPartAction(item);
  if (!parsed.success || parsed.data.collectionId !== collectionId || parsed.data.tmdbId !== request.tmdbId || parsed.data.operationId !== request.operationId ||
      parsed.data.action !== (action === "add" ? "added" : "followed") || !action ||
      item.movieId !== null && parsed.data.movieId !== item.movieId ||
      parsed.data.collectionRevision < request.expectedCollectionRevision || parsed.data.collectionRevision > request.expectedCollectionRevision + 1) return fail();
  return parsed.data;
}

export type CollectionMemberFlow = { operationId: string; stage: "pending" | "complete" | "stopped" | "uncertain"; completed: CollectionMemberReceipt[]; unsent: string[]; issued: string | null; resolutionKey?: string };
/** Settle only the existing operation. Scope changes/unmount may not strand its pending fence. */
export function settleCollectionFlow(previous: CollectionMemberFlow | null | undefined, operationId: string, next: CollectionMemberFlow): CollectionMemberFlow | null | undefined {
  return previous?.operationId === operationId ? next : previous;
}
