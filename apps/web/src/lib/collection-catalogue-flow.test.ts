import { describe, expect, it } from "vitest";
import { collectionCreateRequest, readCollectionCreateReceipt, collectionPartAction, readCollectionMembers, readCollectionMemberReceipt, readCollectionSearch, collectionMemberRequest, settleCollectionFlow } from "./collection-catalogue-flow.js";

const id = "11111111-1111-4111-8111-111111111111", movieId = "22222222-2222-4222-8222-222222222222", operationId = "33333333-3333-4333-8333-333333333333";
const revision = "a".repeat(64), target = { id, providerId: "44" };
const part = { tmdbId: "101", title: "First film", libraryTitle: null, year: 2001, posterUrl: null, revision, state: "not_registered" as const, movieId: null, monitored: null, hasRecordedFile: null, setup: "needs_review" as const, reason: null };
const page = { collectionId: id, collectionRevision: 4, providerId: "44", offset: 0, limit: 25 as const, total: 1, nextOffset: null, items: [part] };
const setup = { representationProfileId: id, expectedRepresentationProfileUpdatedAt: "2026-11-07T00:00:00.000Z", tagIds: [], expectedTagCatalogRevision: revision };

describe("collection catalogue evidence boundaries", () => {
  it("binds search and bounds visible choices; unknown count remains null", () => {
    const input = { q: "Example", configured: true, limit: 5, moreResults: "unknown", results: [{ tmdbId: "44", title: "Example", posterUrl: null, filmCount: null, revision: null, dataState: "unknown" }] };
    expect(readCollectionSearch(input, "Example").results[0]?.filmCount).toBeNull();
    expect(() => readCollectionSearch(input, "Other")).toThrow();
    expect(() => readCollectionSearch({ ...input, results: [{ ...input.results[0], posterUrl: "https://external.invalid/poster.jpg" }] }, "Example")).toThrow();
  });
  it("rejects foreign owner, provider, page and contradictory presence", () => {
    expect(readCollectionMembers(page, target, 0).items).toHaveLength(1);
    expect(() => readCollectionMembers(page, { ...target, id: movieId }, 0)).toThrow();
    expect(() => readCollectionMembers(page, { ...target, providerId: "45" }, 0)).toThrow();
    expect(() => readCollectionMembers(page, target, 25)).toThrow();
    expect(() => readCollectionMembers({ ...page, items: [{ ...part, state: "registered_with_recorded_file", movieId, monitored: true, hasRecordedFile: false }] }, target, 0)).toThrow();
  });
  it("creates only a known explicitly chosen provider revision and validates its exact receipt", () => {
    const choice = { tmdbId: "44", title: "Chosen collection", posterUrl: null, filmCount: 3, revision, dataState: "known" as const };
    const request = collectionCreateRequest(choice, operationId);
    const receipt = { collectionId: id, tmdbId: "44", reviewedCatalogueRevision: revision, operationId, existed: false };
    expect(readCollectionCreateReceipt(receipt, request).collectionId).toBe(id);
    expect(() => collectionCreateRequest({ ...choice, revision: null, filmCount: null, dataState: "unknown" }, operationId)).toThrow();
    for (const patch of [{ tmdbId: "45" }, { operationId: id }, { reviewedCatalogueRevision: "b".repeat(64) }]) expect(() => readCollectionCreateReceipt({ ...receipt, ...patch }, request)).toThrow();
  });
  it("never admits unknown/already followed/present records to Add/Follow", () => {
    expect(collectionPartAction(part)).toBe("add");
    for (const state of ["unknown", "registered_monitored_no_recorded_file", "registered_with_recorded_file"] as const) expect(collectionPartAction({ ...part, state })).toBeNull();
    expect(collectionPartAction({ ...part, state: "registered_unmonitored", movieId, monitored: false, hasRecordedFile: false, setup: "usable" })).toBe("follow");
    expect(collectionPartAction({ ...part, state: "registered_unmonitored", movieId, monitored: false, hasRecordedFile: false })).toBeNull();
  });
  it("uses only loaded reviewed targets and confirmed collection revision progression", () => {
    const request = collectionMemberRequest(page, part, setup, operationId);
    const receipt = { collectionId: id, tmdbId: part.tmdbId, operationId, action: "added", movieId, collectionRevision: 5, enrichment: "queued" };
    expect(readCollectionMemberReceipt(receipt, id, part, request).collectionRevision).toBe(5);
    expect(() => collectionMemberRequest(page, { ...part, tmdbId: "999" }, setup, operationId)).toThrow();
    for (const patch of [{ operationId: id }, { tmdbId: "999" }, { collectionRevision: 7 }, { action: "followed" }]) expect(() => readCollectionMemberReceipt({ ...receipt, ...patch }, id, part, request)).toThrow();
    const followed = { ...part, state: "registered_unmonitored" as const, movieId, monitored: false, hasRecordedFile: false, setup: "usable" as const };
    expect(collectionMemberRequest({ ...page, items: [followed] }, followed, null, operationId).setup).toBeUndefined();
    expect(collectionMemberRequest({ ...page, items: [followed] }, followed, setup, operationId).setup).toBeUndefined();
    expect(() => readCollectionMemberReceipt({ ...receipt, action: "followed", movieId: id }, id, followed, request)).toThrow();
  });
  it("settles only the original existing operation even after its UI scope leaves", () => {
    const pending = { operationId, stage: "pending" as const, completed: [], unsent: ["101"], issued: "101" };
    const uncertain = { ...pending, stage: "uncertain" as const };
    expect(settleCollectionFlow(pending, operationId, uncertain)).toEqual(uncertain);
    expect(settleCollectionFlow(undefined, operationId, uncertain)).toBeUndefined();
    expect(settleCollectionFlow(null, operationId, uncertain)).toBeNull();
    expect(settleCollectionFlow({ ...pending, operationId: id }, operationId, uncertain)?.operationId).toBe(id);
  });
});
