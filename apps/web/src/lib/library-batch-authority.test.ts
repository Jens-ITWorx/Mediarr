import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isCurrentLibraryAdmin, requireLibraryBatchAuthority } from "./library-batch-authority.js";
import { OBSERVE_QUERY_KEY, RUNTIME_STATE_STALE_MS } from "./observe-mode.js";

const qc = new QueryClient();
const scope = ["actor", false] as const;
const session = (role = "admin", id = "actor", adult = false) => ({ user: { id, role }, features: { adult } });
afterEach(() => { qc.clear(); vi.useRealTimers(); });
describe("current authority before each library batch", () => {
  it("permits an administrator preview in Observe without allowing writes", () => {
    qc.setQueryData(["session"], session());
    qc.setQueryData(OBSERVE_QUERY_KEY, { observe: true });
    expect(() => requireLibraryBatchAuthority(qc, scope, false)).not.toThrow();
    expect(() => requireLibraryBatchAuthority(qc, scope, true)).toThrow();
  });
  it("accepts a fresh confirmed non-Observe state", () => {
    qc.setQueryData(["session"], session());
    qc.setQueryData(OBSERVE_QUERY_KEY, { observe: false });
    expect(() => requireLibraryBatchAuthority(qc, scope, true)).not.toThrow();
  });
  it.each(["role", "actor", "adult", "session-error"])("refuses a changed %s", kind => {
    qc.setQueryData(["session"], session(kind === "role" ? "operator" : "admin", kind === "actor" ? "other" : "actor", kind === "adult"));
    if (kind === "session-error") qc.getQueryCache().find({ queryKey: ["session"] })!.setState({ status: "error" });
    expect(isCurrentLibraryAdmin(qc, scope)).toBe(false);
    expect(() => requireLibraryBatchAuthority(qc, scope, false)).toThrow();
  });
  it.each(["unknown", "malformed", "expired", "invalidated", "read-error", "future-timestamp"])("refuses %s Observe evidence", kind => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-11-07T12:00:00Z"));
    qc.setQueryData(["session"], session());
    if (kind !== "unknown") qc.setQueryData(OBSERVE_QUERY_KEY, kind === "malformed" ? { observe: "false" } : { observe: false });
    if (kind === "expired") vi.advanceTimersByTime(RUNTIME_STATE_STALE_MS);
    if (kind === "invalidated") void qc.invalidateQueries({ queryKey: OBSERVE_QUERY_KEY });
    if (kind === "read-error") qc.getQueryCache().find({ queryKey: OBSERVE_QUERY_KEY })!.setState({ status: "error" });
    if (kind === "future-timestamp") vi.setSystemTime(new Date("2026-11-07T11:59:59Z"));
    expect(() => requireLibraryBatchAuthority(qc, scope, true)).toThrow();
  });
});
