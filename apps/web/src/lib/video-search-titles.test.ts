import { describe, expect, it } from "vitest";
import type { VideoTitleAliasesSnapshot } from "@mediarr/contracts";
import { readVideoSearchTitles, readVideoSearchTitlesTarget, readVideoSearchTitleReceipt, settleVideoSearchTitlesFlow, videoSearchTitleRequest } from "./video-search-titles.js";
const id = "11111111-1111-4111-8111-111111111111", aliasId = "22222222-2222-4222-8222-222222222222", target = { kind: "series" as const, id };
const snapshot = (): VideoTitleAliasesSnapshot => ({ ...target, canonicalTitle: "Canonical title", revision: "a".repeat(64), hasMore: false,
  aliases: [{ id: aliasId, title: "Existing alias", type: "aka", language: null, region: null, createdAt: "2026-11-07T00:00:00.000Z" }] });
describe("video search title review", () => {
  it("uses only explicit supported UUID targets, with no episode, href or legacy id fallback", () => {
    expect(readVideoSearchTitlesTarget(target)).toEqual(target);
    for (const value of [null, { resourceRef: `episode:${id}` }, { kind: "episode", id }, { kind: "series", id: "foreign" }, { href: `/series/${id}` }, { kind: "movie", id: 3 }]) expect(readVideoSearchTitlesTarget(value)).toBeNull();
  });
  it("binds bounded snapshots to exact kind and parent identity", () => {
    expect(readVideoSearchTitles(snapshot(), target).aliases).toHaveLength(1);
    for (const value of [{ ...snapshot(), kind: "movie" }, { ...snapshot(), id: aliasId }, { ...snapshot(), revision: "bad" }, { ...snapshot(), aliases: [...snapshot().aliases, ...snapshot().aliases] }]) expect(() => readVideoSearchTitles(value, target)).toThrow();
  });
  it("normalizes a single-line title and rejects canonical, existing and capacity duplicates", () => {
    expect(videoSearchTitleRequest(snapshot(), "  Extra   zoektitel  ")).toEqual({ expectedRevision: "a".repeat(64), title: "Extra zoektitel" });
    expect(videoSearchTitleRequest(snapshot(), "Cafe\u0301").title).toBe("Caf\u00e9");
    for (const title of [" canonical   TITLE ", "EXISTING ALIAS", "\nnew title", "x".repeat(201), "   "]) expect(() => videoSearchTitleRequest(snapshot(), title)).toThrow();
    expect(() => videoSearchTitleRequest({ ...snapshot(), hasMore: true }, "New title")).toThrow();
    expect(() => videoSearchTitleRequest({ ...snapshot(), aliases: Array.from({ length: 20 }, (_, index) => ({ ...snapshot().aliases[0]!, title: String(index) })) }, "New title")).toThrow();
  });
  it("requires a changed exact-resource receipt containing the submitted title under its added ID", () => {
    const request = videoSearchTitleRequest(snapshot(), "New title"), addedId = "33333333-3333-4333-8333-333333333333";
    const updated = { ...snapshot(), revision: "b".repeat(64), aliases: [...snapshot().aliases, { ...snapshot().aliases[0]!, id: addedId, title: request.title }] };
    expect(readVideoSearchTitleReceipt({ snapshot: updated, addedAliasId: addedId }, target, request, snapshot()).snapshot.revision).toBe(updated.revision);
    for (const value of [
      { snapshot: { ...updated, revision: request.expectedRevision }, addedAliasId: addedId },
      { snapshot: { ...updated, kind: "movie" }, addedAliasId: addedId },
      { snapshot: { ...updated, canonicalTitle: "Renamed canonical" }, addedAliasId: addedId },
      { snapshot: { ...updated, aliases: [updated.aliases[1]!] }, addedAliasId: addedId },
      { snapshot: { ...updated, aliases: [{ ...updated.aliases[0]!, title: "Rewritten old alias" }, updated.aliases[1]!] }, addedAliasId: addedId },
      { snapshot: { ...updated, aliases: [updated.aliases[0]!, { ...updated.aliases[1]!, language: "nl" }] }, addedAliasId: addedId },
      { snapshot: { ...updated, hasMore: true }, addedAliasId: addedId },
      { snapshot: snapshot(), addedAliasId: aliasId }, { snapshot: updated, addedAliasId: id },
    ]) expect(() => readVideoSearchTitleReceipt(value, target, request, snapshot())).toThrow();
  });
  it("settles only the original operation after unmount or actor replacement, without recreating purged entries", () => {
    const pending = { operationId: "original", stage: "pending" as const }, uncertain = { operationId: "original", stage: "uncertain" as const };
    expect(settleVideoSearchTitlesFlow(pending, "original", uncertain)).toEqual(uncertain);
    expect(settleVideoSearchTitlesFlow(pending, "original", null)).toBeNull();
    expect(settleVideoSearchTitlesFlow(undefined, "original", uncertain)).toBeUndefined();
    expect(settleVideoSearchTitlesFlow({ operationId: "replacement", stage: "pending" }, "original", uncertain)).toEqual({ operationId: "replacement", stage: "pending" });
  });
});
