import { describe, expect, it } from "vitest";
import {
  isPersistableKey,
  PERSIST_MAX_AGE_MS,
  usableSnapshot,
  restoredStandAt,
} from "./query-persist.js";

const now = Date.parse("2026-11-06T12:00:00Z");
const query = (queryKey: unknown[], dataUpdatedAt = now - 1000) => ({
  queryKey,
  queryHash: JSON.stringify(queryKey),
  state: {
    data: { ok: true },
    dataUpdateCount: 1,
    dataUpdatedAt,
    error: null,
    errorUpdateCount: 0,
    errorUpdatedAt: 0,
    fetchFailureCount: 0,
    fetchFailureReason: null,
    fetchMeta: null,
    isInvalidated: false,
    status: "success" as const,
    fetchStatus: "idle" as const,
  },
});

describe("query persistence (MA012)", () => {
  it("keeps only the read-only overviews", () => {
    expect(isPersistableKey(["home", "this-week", "2026-11-06"])).toBe(true);
    expect(isPersistableKey(["movies", "list", "filter=missing"])).toBe(true);
    expect(isPersistableKey(["wanted", "missing"])).toBe(true);
    expect(isPersistableKey(["movies", "detail"])).toBe(false);
    expect(isPersistableKey(["session"])).toBe(false);
    expect(isPersistableKey(["integrations"])).toBe(false);
    expect(isPersistableKey([42])).toBe(false);
    expect(isPersistableKey(["home", "attention", "user-1", false])).toBe(true);
    expect(isPersistableKey(["home", "attention", "user-1", true])).toBe(false);
  });

  it("restores a recent snapshot of one account, always stale", () => {
    const snapshot = usableSnapshot(
      {
        userId: "u1",
        scope: { userId: "u1", role: "user", adult: false },
        savedAt: now - 60_000,
        state: { mutations: [], queries: [query(["home", "attention"]), query(["settings"])] },
      },
      now
    );
    expect(snapshot?.userId).toBe("u1");
    expect(snapshot?.state.queries.map((q) => q.queryKey)).toEqual([["home", "attention"]]);
    expect(snapshot?.state.queries[0]?.state.dataUpdatedAt).toBe(0);
    expect(snapshot?.state.queries[0]?.state.isInvalidated).toBe(true);
  });

  it("rejects legacy, private, mismatched and cyclic cache envelopes", () => {
    const base = {
      userId: "u1",
      savedAt: now,
      state: { mutations: [], queries: [query(["home"])] },
    };
    expect(usableSnapshot(base, now)).toBeNull();
    expect(
      usableSnapshot({ ...base, scope: { userId: "u2", role: "user", adult: false } }, now)
    ).toBeNull();
    expect(
      usableSnapshot({ ...base, scope: { userId: "u1", role: "admin", adult: true } }, now)
    ).toBeNull();
    expect(
      usableSnapshot(
        { ...base, scope: { userId: "u1", role: "user", adult: false }, savedAt: NaN },
        now
      )
    ).toBeNull();
    const cyclic: Record<string, unknown> = { ...base };
    cyclic.self = cyclic;
    expect(usableSnapshot(cyclic, now)).toBeNull();
    expect(
      usableSnapshot(
        {
          ...base,
          scope: { userId: "u1", role: "user", adult: false },
          state: { queries: [null, {}, query(["home"])] },
        },
        now
      )?.state.queries
    ).toHaveLength(1);
  });

  it("refuses old, anonymous or malformed snapshots", () => {
    const state = { mutations: [], queries: [query(["home"])] };
    expect(
      usableSnapshot(
        {
          userId: "u1",
          scope: { userId: "u1", role: "user", adult: false },
          savedAt: now - PERSIST_MAX_AGE_MS - 1,
          state,
        },
        now
      )
    ).toBeNull();
    expect(
      usableSnapshot(
        { userId: "", scope: { userId: "", role: "user", adult: false }, savedAt: now, state },
        now
      )
    ).toBeNull();
    expect(
      usableSnapshot(
        {
          userId: "u1",
          scope: { userId: "u1", role: "user", adult: false },
          savedAt: now,
          state: {},
        },
        now
      )
    ).toBeNull();
    expect(usableSnapshot("nope", now)).toBeNull();
  });
});

describe("cached stand on screen (MA114)", () => {
  it("names the snapshot time while a shown query still holds restored data", () => {
    expect(restoredStandAt([{ observers: 1, hasData: true, updatedAt: 0 }], 1_000)).toBe(1_000);
    expect(restoredStandAt([{ observers: 1, hasData: true, updatedAt: 5 }], 1_000)).toBeNull();
    expect(restoredStandAt([{ observers: 0, hasData: true, updatedAt: 0 }], 1_000)).toBeNull();
    expect(restoredStandAt([{ observers: 1, hasData: false, updatedAt: 0 }], 1_000)).toBeNull();
    expect(restoredStandAt([{ observers: 1, hasData: true, updatedAt: 0 }], null)).toBeNull();
  });
});
