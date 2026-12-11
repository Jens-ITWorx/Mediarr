import { describe, expect, it } from "vitest";
import {
  bookWorkSeriesAccess,
  bookWorkSeriesRequest,
  createBookWorkSeriesChange,
  isBookWorkSeriesResponse,
  isCurrentBookWorkSeriesChange,
  parseBookWorkSeriesDraft,
  parseBookWorkSeriesSnapshot,
  resolveBookWorkSeries,
  validateBookWorkSeriesPair,
} from "./book-work-series.js";

const workId = "11111111-1111-4111-8111-111111111111";
const authorId = "22222222-2222-4222-8222-222222222222";
const foreignId = "33333333-3333-4333-8333-333333333333";
const pair = { seriesName: "  Exact Series  ", seriesPosition: 0.5 };
const clear = { seriesName: null, seriesPosition: null };
const work = { identityId: workId, authorIdentityId: authorId, ...pair };
const author = { identityId: authorId };
const snapshot = (manual = false) => ({
  workIdentityId: workId,
  authorIdentityId: authorId,
  ...pair,
  field: {
    value: { ...pair },
    sourceProvider: manual ? ("manual" as const) : null,
    locked: manual,
  },
  revision: "a".repeat(64),
});
const access = () => ({
  expectedWorkId: workId,
  work,
  author,
  sessionReady: true,
  isAdmin: true,
  observeReady: true,
  observe: false,
  detailReady: true,
});

describe("Book Work series review", () => {
  it("preserves the exact raw pair and a coherent nullable manual field", () => {
    expect(parseBookWorkSeriesSnapshot(snapshot())).toEqual(snapshot());
    expect(resolveBookWorkSeries(work, author, snapshot(), workId)).toEqual(snapshot());
    expect(validateBookWorkSeriesPair(pair)).toEqual({ valid: true, value: pair });
    expect(validateBookWorkSeriesPair(clear)).toEqual({ valid: true, value: clear });
  });
  it.each([
    {},
    { ...snapshot(), extra: true },
    { ...snapshot(), workIdentityId: foreignId },
    { ...snapshot(), authorIdentityId: foreignId },
    { ...snapshot(), revision: "bad" },
    { ...snapshot(), field: { value: null, sourceProvider: null, locked: false } },
    { ...snapshot(), field: { value: pair, sourceProvider: "manual", locked: false } },
    { ...snapshot(), field: { value: clear, sourceProvider: null, locked: false } },
    { ...snapshot(), field: { value: pair, sourceProvider: "provider", locked: true } },
    { ...snapshot(), seriesName: "Exact Series" },
  ])("refuses malformed, wrong-scope and incoherent snapshots %#", (value) => {
    expect(resolveBookWorkSeries(work, author, value, workId)).toBeNull();
  });
  it("requires current exact Work/Author membership and raw projection", () => {
    expect(resolveBookWorkSeries(work, { identityId: foreignId }, snapshot(), workId)).toBeNull();
    expect(
      resolveBookWorkSeries({ ...work, seriesPosition: 1 }, author, snapshot(), workId)
    ).toBeNull();
    expect(
      resolveBookWorkSeries({ ...work, authorIdentityId: undefined }, author, snapshot(), workId)
    ).toBeNull();
  });
  it.each([
    {},
    { seriesName: "Series" },
    { seriesPosition: 1 },
    { ...pair, extra: 1 },
    { seriesName: null, seriesPosition: 0 },
    { seriesName: "", seriesPosition: null },
    { seriesName: " \t ", seriesPosition: null },
    { seriesName: "Bad\nSeries", seriesPosition: 1 },
    { seriesName: "Bad\u0085Series", seriesPosition: 1 },
    { seriesName: 1, seriesPosition: 1 },
    { seriesName: "x".repeat(1001), seriesPosition: 1 },
    { seriesName: "Series", seriesPosition: -1 },
    { seriesName: "Series", seriesPosition: Infinity },
    { seriesName: "Series", seriesPosition: NaN },
    { seriesName: "Series", seriesPosition: "0" },
  ])("rejects invalid raw pairs without coercion %#", (value) => {
    expect(validateBookWorkSeriesPair(value).valid).toBe(false);
  });
  it.each([0, 0.5, 1.25, 1e20])("permits finite nonnegative position %s", (seriesPosition) => {
    expect(validateBookWorkSeriesPair({ seriesName: "a".repeat(1000), seriesPosition }).valid).toBe(
      true
    );
  });
  it("parses an explicitly entered decimal, unknown position and clear without losing the draft", () => {
    expect(parseBookWorkSeriesDraft(pair.seriesName, "0.5", false)).toEqual({
      valid: true,
      value: pair,
    });
    expect(parseBookWorkSeriesDraft(pair.seriesName, "0", false)).toEqual({
      valid: true,
      value: { ...pair, seriesPosition: 0 },
    });
    expect(parseBookWorkSeriesDraft(pair.seriesName, "", false)).toEqual({
      valid: true,
      value: { ...pair, seriesPosition: null },
    });
    expect(parseBookWorkSeriesDraft("", "bad", true)).toEqual({ valid: true, value: clear });
    for (const position of [" ", "0x10", "Infinity", "NaN", "-1", "1,5", " 0 "]) {
      expect(parseBookWorkSeriesDraft("Series", position, false).valid).toBe(false);
    }
  });
  it("distinguishes a manual no-op from establishing authority over the same raw pair", () => {
    expect(createBookWorkSeriesChange(snapshot(true), pair)).toBeNull();
    expect(createBookWorkSeriesChange(snapshot(), pair)).not.toBeNull();
    const absent = {
      ...snapshot(),
      ...clear,
      field: { value: clear, sourceProvider: null, locked: false },
    };
    expect(createBookWorkSeriesChange(absent, clear)).not.toBeNull();
    const committed = {
      ...absent,
      field: { value: clear, sourceProvider: "manual" as const, locked: true },
      revision: "b".repeat(64),
    };
    expect(createBookWorkSeriesChange(committed, clear)).toBeNull();
  });
  it("creates detached review/request witnesses and rejects later forged changes", () => {
    const source = snapshot();
    const change = createBookWorkSeriesChange(source, clear)!;
    source.field.value.seriesName = "Changed externally";
    expect(change.reviewed.field.value).toEqual(pair);
    expect(bookWorkSeriesRequest(change)).toEqual({
      expectedRevision: "a".repeat(64),
      changes: clear,
    });
    expect(bookWorkSeriesRequest({ ...change, expectedRevision: "b".repeat(64) })).toBeNull();
    expect(isCurrentBookWorkSeriesChange(work, author, snapshot(), workId, change)).toBe(true);
    expect(
      isCurrentBookWorkSeriesChange(
        work,
        author,
        { ...snapshot(), revision: "c".repeat(64) },
        workId,
        change
      )
    ).toBe(false);
    expect(isCurrentBookWorkSeriesChange(work, author, snapshot(true), workId, change)).toBe(false);
  });
  it("requires a strictly scoped, exact pair, newly manual acknowledgement", () => {
    const change = createBookWorkSeriesChange(snapshot(), clear)!;
    const ack = {
      ...snapshot(true),
      ...clear,
      field: { value: clear, sourceProvider: "manual", locked: true },
      revision: "b".repeat(64),
    };
    expect(isBookWorkSeriesResponse(ack, change)).toBe(true);
    for (const wrong of [
      { ...ack, extra: true },
      { ...ack, workIdentityId: foreignId },
      { ...ack, authorIdentityId: foreignId },
      { ...ack, revision: change.expectedRevision },
      { ...ack, seriesName: "Unexpected" },
      { ...ack, field: { value: clear, sourceProvider: null, locked: false } },
    ])
      expect(isBookWorkSeriesResponse(wrong, change)).toBe(false);
  });
  it("fails closed for every unavailable authority or context input", () => {
    expect(bookWorkSeriesAccess(access())).toEqual({ allowed: true });
    for (const patch of [
      { sessionReady: false },
      { isAdmin: false },
      { observeReady: false },
      { observe: "false" },
      { observe: true },
      { detailReady: false },
      { author: null },
      { expectedWorkId: foreignId },
      { work: { ...work, authorIdentityId: foreignId } },
    ])
      expect(bookWorkSeriesAccess({ ...access(), ...patch }).allowed).toBe(false);
  });
});
