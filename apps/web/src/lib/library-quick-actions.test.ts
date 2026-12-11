import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requireAcquisitionAuthority } from "./acquisition-action-authority.js";
import { parseSeriesSearchRequests, readSeriesSearchReceipt, requireSeriesSearchReceipt } from "./series-search-state.js";
import { parseRelatedCandidates, parseRelatedMedia } from "./related-media.js";
import { OBSERVE_QUERY_KEY, RUNTIME_MODE_QUERY_KEY } from "./observe-mode.js";

const qc = new QueryClient();
afterEach(() => { qc.clear(); vi.useRealTimers(); });
describe("quick-action authority", () => {
  it.each(["admin", "operator"])("permits current %s acquisition", role => {
    qc.setQueryData(["session"], { user: { id: "actor", role } });
    qc.setQueryData(OBSERVE_QUERY_KEY, { observe: false });
    qc.setQueryData(RUNTIME_MODE_QUERY_KEY, { semantics: { mode: "safe" } });
    expect(() => requireAcquisitionAuthority(qc, ["actor", false], true)).not.toThrow();
  });
  it.each(["user", "actor", "observe", "stale", "mode", "unknown-mode"])("refuses %s evidence", kind => {
    qc.setQueryData(["session"], { user: { id: kind === "actor" ? "other" : "actor", role: kind === "user" ? "user" : "admin" } });
    qc.setQueryData(OBSERVE_QUERY_KEY, { observe: kind === "observe" });
    if (kind !== "unknown-mode") qc.setQueryData(RUNTIME_MODE_QUERY_KEY, { semantics: { mode: kind === "mode" ? "paused" : "normal" } });
    if (kind === "stale") qc.getQueryCache().find({ queryKey: OBSERVE_QUERY_KEY })!.setState({ dataUpdatedAt: Date.now() - 31_000 });
    expect(() => requireAcquisitionAuthority(qc, ["actor", false], true)).toThrow();
  });
});
const request = () => ({ id: "request", state: "pending", registered: 0, counts: { queued: 0 }, error: null,
  jobId: null, syncJobId: null, createdAt: "2026-11-07", updatedAt: "2026-11-07" });
describe("series search does not turn malformed state into an idle queue", () => {
  it("accepts empty and populated valid histories", () => {
    expect(parseSeriesSearchRequests({ requests: [] }).requests).toEqual([]);
    expect(parseSeriesSearchRequests({ requests: [request()] }).requests).toHaveLength(1);
  });
  it.each([null, {}, { requests: [null] }, { requests: [request(), request()] },
    { requests: [{ ...request(), counts: null }] }, { requests: [{ ...request(), counts: { queued: -1 } }] },
    { requests: [{ ...request(), id: "" }] }, { requests: [{ ...request(), registered: "0" }] }])("refuses %j", value => {
    expect(() => parseSeriesSearchRequests(value)).toThrow();
  });
  it("requires the exact scheduled request receipt", () => {
    expect(readSeriesSearchReceipt({ status: "scheduled", requestId: "adopted" })).toBe("adopted");
    expect(() => requireSeriesSearchReceipt({ status: "scheduled", requestId: "request" }, "request")).not.toThrow();
    for (const value of [{}, { status: "scheduled", requestId: "other" }, { status: "completed", requestId: "request" }])
      expect(() => requireSeriesSearchReceipt(value, "request")).toThrow();
  });
});
const item = () => ({ ref: "movie:item", title: "Film", domain: "Movie", route: "/movie/item" });
describe("related media evidence", () => {
  it("accepts actual empty or linked results", () => {
    expect(parseRelatedMedia({ relations: [] }).relations).toEqual([]);
    expect(parseRelatedMedia({ relations: [{ id: "link", kind: "related", label: "Related", item: item() }] }).relations).toHaveLength(1);
    expect(parseRelatedCandidates({ candidates: [item()] }).candidates).toHaveLength(1);
  });
  it.each([null, {}, { candidates: [null] }, { candidates: [item(), item()] },
    { candidates: [{ ...item(), route: "//external.example" }] }, { candidates: [{ ...item(), route: "/\\external.example" }] }])("refuses malformed candidates %j", value => {
    expect(() => parseRelatedCandidates(value)).toThrow();
  });
  it("refuses links without a valid target", () => {
    expect(() => parseRelatedMedia({ relations: [{ id: "link", kind: "related", label: "Related", item: null }] })).toThrow();
  });
});
