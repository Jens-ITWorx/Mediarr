import { describe, expect, it } from "vitest";
import { createSeenIds } from "./live-updates.js";
import {
  importNoticeToast,
  importedRef,
  liveEventId,
  parseResourceNotices,
  pushActionFromSearch,
  pushJobRetryFromSearch,
  pushSearchOutcome,
} from "./notices.js";

const MOVIE = "movie:11111111-2222-4333-8444-555555555555";

it("accepts only an opaque retry job ID, never a payload or a different action", () => {
  const jobId = "11111111-2222-4333-8444-555555555555";
  expect(pushJobRetryFromSearch(`?pushAction=retry&jobId=${jobId}`)).toEqual({ kind: "retry", jobId });
  expect(pushJobRetryFromSearch("?pushAction=retry&jobId=../../jobs")).toBeNull();
  expect(pushJobRetryFromSearch(`?pushAction=approve&jobId=${jobId}`)).toBeNull();
  expect(pushJobRetryFromSearch("?pushAction=retry&ref=movie:123")).toBeNull();
});

describe("push button that asks to search again (SN086)", () => {
  it("accepts only a well-formed movie or episode ref", () => {
    expect(pushActionFromSearch(`?pushAction=search&ref=${encodeURIComponent(MOVIE)}`)).toEqual({ kind: "search", ref: MOVIE });
    expect(pushActionFromSearch(`?pushAction=search&ref=${encodeURIComponent(MOVIE.toUpperCase())}`)?.ref).toBe(MOVIE);
    expect(pushActionFromSearch("?pushAction=search&ref=artist:abc")).toBeNull();
    expect(pushActionFromSearch(`?pushAction=delete&ref=${encodeURIComponent(MOVIE)}`)).toBeNull();
    expect(pushActionFromSearch("?ref=x")).toBeNull();
  });
  it("tells a refusal under Observe apart from other failures", () => {
    expect(pushSearchOutcome({ apiError: { code: "EFFECT_DENIED" } })).toBe("observe");
    expect(pushSearchOutcome({ apiError: { code: "FORBIDDEN" } })).toBe("failed");
  });
});

describe("import toast with poster (VI085)", () => {
  const dune = { ref: MOVIE, title: "Dune (2021)", href: "/movie/1", posterUrl: "/api/v1/artwork/poster/1", quality: "2160p WEB-DL" };
  it("reads only import.completed events with a library ref", () => {
    expect(importedRef(JSON.stringify({ id: "e1", type: "import.completed", resourceRef: MOVIE }))).toBe(MOVIE);
    expect(importedRef({ type: "import.failed", resourceRef: MOVIE })).toBeNull();
    expect(importedRef({ type: "import.completed", resourceRef: "adult-scene:x" })).toBeNull();
    expect(importedRef("not json")).toBeNull();
    expect(liveEventId(JSON.stringify({ id: "e1" }))).toBe("e1");
  });
  it("keeps only same-origin pages and Mediarr's own artwork", () => {
    const [item] = parseResourceNotices({ items: [{ ...dune, href: "https://evil.example", posterUrl: "https://cdn.example/x.jpg" }] });
    expect(item).toMatchObject({ href: null, posterUrl: null });
    expect(parseResourceNotices({ items: [{ ref: MOVIE }] })).toEqual([]);
    expect(parseResourceNotices(null)).toEqual([]);
  });
  it("one import names title, quality and poster; several become one bundled toast", () => {
    expect(importNoticeToast([dune], 1)).toEqual({ title: expect.stringContaining("Dune (2021)"), detail: "2160p WEB-DL", posterUrl: dune.posterUrl, href: "/movie/1" });
    expect(importNoticeToast([], 1)?.title).toBeTruthy();
    const many = importNoticeToast([dune, { ...dune, ref: "x", title: "Arrival" }], 3);
    expect(many?.title).toContain("3");
    expect(many?.detail).toBe("Dune (2021), Arrival …");
    expect(importNoticeToast([], 0)).toBeNull();
  });
  it("handles an event id once, however many streams deliver it", () => {
    const seen = createSeenIds(2);
    expect(seen.first("a")).toBe(true);
    expect(seen.first("a")).toBe(false);
    seen.first("b");
    seen.first("c");
    expect(seen.first("a")).toBe(true);
  });
});
